// Text extraction + integrity scanning of stored files in worker threads, with per-file time and size
// limits, so a pathological PDF/.docx cannot hang the server. Workers run
// `@evalbot/integrity/worker` (loaded by Node directly); a worker that exceeds the time limit is
// terminated and replaced. EVALBOT_PARSE_WORKER=inline runs everything in-process instead (no hard
// time limit; used as a fallback when a worker cannot start).
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import {
	DEFAULT_PARSE_LIMITS,
	DocxError,
	extractFileText,
	ParseLimitError,
	scanFile,
	type ExtractedText,
	type ParseLimits,
	type ParseMessage,
	type ParseRequest,
	type ScanResult
} from '@evalbot/integrity';

function envNum(name: string, fallback: number): number {
	const v = Number(process.env[name]);
	return Number.isFinite(v) && v > 0 ? v : fallback;
}

/** Limits (env-overridable): pages/chars per file, seconds per phase (extraction; scanning). */
export function parseLimits(): ParseLimits & { timeoutMs: number } {
	return {
		maxPages: envNum('EVALBOT_MAX_PARSE_PAGES', DEFAULT_PARSE_LIMITS.maxPages),
		maxChars: envNum('EVALBOT_MAX_PARSE_CHARS', DEFAULT_PARSE_LIMITS.maxChars),
		timeoutMs: envNum('EVALBOT_PARSE_TIMEOUT_SECONDS', 60) * 1000
	};
}

export interface ParseOutcome {
	/** Extraction result, or the reason it failed (the file gets status 'error'). */
	text: ExtractedText | null;
	textError: string | null;
	/** Scan result, or why scanning failed (non-fatal). Both null when scanning was not requested. */
	scan: ScanResult | null;
	scanError: string | null;
}

const message = (name: string, msg: string) =>
	name === 'ParseLimitError' || name === 'DocxError' ? msg : msg || name;

// ---------------------------------------------------------------- worker pool

interface Job {
	req: Omit<ParseRequest, 'id'>;
	resolve: (o: ParseOutcome) => void;
}

interface Slot {
	worker: Worker;
	busy: Job | null;
	id: number;
	out: ParseOutcome;
	timer: ReturnType<typeof setTimeout> | null;
	phase: 'extract' | 'scan';
	jobs: number;
}

/** Recycle a worker after this many files (pdf.js caches, fragmentation). */
const RECYCLE_AFTER = 100;

class ParsePool {
	private slots: Slot[] = [];
	private queue: Job[] = [];
	private nextId = 1;
	private workerPath: string | null = null;

	constructor(private size: number) {}

	run(req: Omit<ParseRequest, 'id'>): Promise<ParseOutcome> {
		return new Promise((resolve) => {
			this.queue.push({ req, resolve });
			this.pump();
		});
	}

	private path(): string {
		// Resolved from the project root: works in dev (vite), in the build (adapter-node) and in tests.
		this.workerPath ??= createRequire(join(process.cwd(), 'package.json')).resolve(
			'@evalbot/integrity/worker'
		);
		return this.workerPath;
	}

	private spawn(): Slot {
		const worker = new Worker(this.path());
		worker.unref();
		const slot: Slot = {
			worker,
			busy: null,
			id: 0,
			out: emptyOutcome(),
			timer: null,
			phase: 'extract',
			jobs: 0
		};
		worker.on('message', (m: ParseMessage) => this.onMessage(slot, m));
		worker.on('error', (e) => this.fail(slot, e instanceof Error ? e.message : String(e)));
		worker.on('exit', () => {
			if (slot.busy) this.fail(slot, 'the parser stopped unexpectedly');
			this.slots = this.slots.filter((s) => s !== slot);
			this.pump();
		});
		this.slots.push(slot);
		return slot;
	}

	private pump(): void {
		while (this.queue.length) {
			let slot = this.slots.find((s) => !s.busy);
			if (!slot && this.slots.length < this.size) {
				try {
					slot = this.spawn();
				} catch (e) {
					// No worker possible (e.g. resolution failed): run the job in-process.
					console.warn('[parse] worker unavailable, parsing in-process:', e);
					const job = this.queue.shift()!;
					void parseInline(job.req).then(job.resolve);
					continue;
				}
			}
			if (!slot) return;
			const job = this.queue.shift()!;
			slot.busy = job;
			slot.id = this.nextId++;
			slot.out = emptyOutcome();
			slot.phase = job.req.extract ? 'extract' : 'scan';
			slot.jobs++;
			slot.worker.ref();
			this.arm(slot);
			const bytes = new Uint8Array(job.req.bytes); // copy: transferred to the worker
			slot.worker.postMessage({ ...job.req, id: slot.id, bytes } satisfies ParseRequest, [
				bytes.buffer
			]);
		}
	}

	private arm(slot: Slot): void {
		if (slot.timer) clearTimeout(slot.timer);
		const { timeoutMs } = parseLimits();
		slot.timer = setTimeout(() => {
			const secs = Math.round(timeoutMs / 1000);
			const why = `Took longer than ${secs} s (EVALBOT_PARSE_TIMEOUT_SECONDS); the file may be malformed or too complex`;
			if (slot.phase === 'extract') slot.out.textError = why;
			else slot.out.scanError = why;
			this.finish(slot, true);
		}, timeoutMs);
	}

	private onMessage(slot: Slot, m: ParseMessage): void {
		if (!slot.busy || m.id !== slot.id) return;
		switch (m.type) {
			case 'extracted':
				slot.out.text = m.result;
				if (slot.busy.req.scan) {
					slot.phase = 'scan';
					this.arm(slot); // the scan gets its own time budget
				}
				break;
			case 'extract-error':
				slot.out.textError = message(m.name, m.message);
				break;
			case 'scanned':
				slot.out.scan = m.result;
				break;
			case 'scan-error':
				slot.out.scanError = message(m.name, m.message);
				break;
			case 'done':
				this.finish(slot, false);
				break;
		}
	}

	private fail(slot: Slot, why: string): void {
		if (!slot.busy) return;
		if (slot.phase === 'extract' && !slot.out.text)
			slot.out.textError ??= `Could not be read: ${why}`;
		else slot.out.scanError ??= why;
		this.finish(slot, true);
	}

	private finish(slot: Slot, kill: boolean): void {
		if (slot.timer) clearTimeout(slot.timer);
		slot.timer = null;
		const job = slot.busy;
		slot.busy = null;
		if (job) job.resolve(slot.out);
		if (kill || slot.jobs >= RECYCLE_AFTER) {
			this.slots = this.slots.filter((s) => s !== slot);
			void slot.worker.terminate();
		} else slot.worker.unref();
		this.pump();
	}

	/** Terminate every worker (tests). */
	async close(): Promise<void> {
		const ws = this.slots.map((s) => s.worker);
		this.slots = [];
		await Promise.all(ws.map((w) => w.terminate()));
	}
}

const emptyOutcome = (): ParseOutcome => ({
	text: null,
	textError: null,
	scan: null,
	scanError: null
});

const errText = (e: unknown) =>
	e instanceof ParseLimitError || e instanceof DocxError
		? e.message
		: e instanceof Error
			? e.message
			: String(e);

/** In-process extraction + scan (no hard time limit). */
export async function parseInline(req: Omit<ParseRequest, 'id'>): Promise<ParseOutcome> {
	const out = emptyOutcome();
	if (req.extract) {
		try {
			out.text = await extractFileText(req.kind, req.bytes, req.limits);
		} catch (e) {
			out.textError = errText(e);
			return out;
		}
	}
	if (req.scan) {
		try {
			out.scan = await scanFile(req.kind, req.bytes);
		} catch (e) {
			out.scanError = errText(e);
		}
	}
	return out;
}

const KEY = Symbol.for('evalbot.parsePool');
type G = typeof globalThis & { [KEY]?: ParsePool };

function pool(): ParsePool {
	const g = globalThis as G;
	return (g[KEY] ??= new ParsePool(Math.max(1, Math.floor(envNum('EVALBOT_PARSE_WORKERS', 2)))));
}

/**
 * Extract (`extract`) and/or scan (`scan`) one file under the parse limits. Never throws: failures are
 * reported in the outcome (extraction errors are fatal for the file, scan errors are not).
 */
export function parseFile(
	kind: 'pdf' | 'docx',
	bytes: Uint8Array,
	opts: { extract?: boolean; scan?: boolean } = {}
): Promise<ParseOutcome> {
	const { timeoutMs: _t, ...limits } = parseLimits();
	void _t;
	const req = { kind, bytes, limits, extract: opts.extract ?? true, scan: opts.scan ?? true };
	if (process.env.EVALBOT_PARSE_WORKER === 'inline') return parseInline(req);
	return pool().run(req);
}

/** Stop the worker pool (tests). */
export async function closeParsePool(): Promise<void> {
	const g = globalThis as G;
	const p = g[KEY];
	delete g[KEY];
	await p?.close();
}
