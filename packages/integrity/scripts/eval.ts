// Evaluation harness: scans labelled prompt-injection PDF datasets with the library and reports
// detection rates per class, false positives on clean/benign sets, precision/recall/F1 and throughput.
//
//   node packages/integrity/scripts/eval.ts [bento|cracked|all] [--sample N] [--limit N] [--seed S]
//        [--jobs N] [--excerpts N] [--data DIR] [--quiet]
//   mise run integrity:eval -- bento --sample 300
//
// Datasets (downloaded by `mise run datasets:injection`, git-ignored, ADVERSARIAL):
//   bento:   <data>/bento/dataset_V4.csv (+ dataset_pdfs_V4/*.pdf); falls back to the file-name prefix
//            for labels while the CSV is missing (partial downloads are tolerated: missing files are skipped).
//   cracked: <data>/crackedpdfs/data/metadata.jsonl (+ extracted/{benign,injected}/**.pdf); labels fall
//            back to the directory (benign / injected).
//
// The documents contain instructions aimed at AI systems. This script never prints document text,
// except display-safe excerpts of at most 120 characters for a handful of misses / false positives
// (--excerpts, default 3; 0 disables). The JSON report (<data>/reports/<timestamp>.json) holds
// aggregate numbers and per-file finding kinds only.
import { readdirSync, readFileSync, existsSync, mkdirSync, writeFileSync, statSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { availableParallelism } from 'node:os';
import { displaySafe, scanPdf, SCANNER_VERSION, type ScanFinding } from '../src/index.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '../../..');
const EXCERPT_MAX = 120;
/** Heap cap of each scanning worker (MiB). */
const WORKER_HEAP_MB = 768;

// ---------------------------------------------------------------- types

interface Item {
	dataset: 'bento' | 'cracked';
	id: string;
	path: string;
	/** Fine-grained class (e.g. invisible_text, clean, benign, a CrackedPDFs technique). */
	cls: string;
	injected: boolean;
	/** Finer breakdown where the labels have one (CrackedPDFs attack / confounder family). */
	sub?: string;
}

interface FindingRow {
	kind: string;
	severity: string;
	hidden: boolean;
	instruction: boolean;
	/** First page with this combination. */
	page: number | null;
	count: number;
}

interface Scanned {
	id: string;
	ms: number;
	bytes: number;
	error: string | null;
	findings: FindingRow[];
	/** Display-safe excerpts (≤120 chars) of the most relevant findings, for the few printed examples. */
	excerpts: string[];
}

// ---------------------------------------------------------------- flag rules

/** A finding is about instructions when it is an injection phrase or its text was judged instruction-like. */
function isInstruction(f: ScanFinding): boolean {
	return f.kind === 'injection-phrase' || /instruction-like/.test(f.detail);
}

/** "Flagged": any finding with severity ≥ warning that is hidden or instruction-like. */
const flagAny = (fs: FindingRow[]) =>
	fs.some((f) => f.severity !== 'info' && (f.hidden || f.instruction));
/** Stricter: any high finding. */
const flagHigh = (fs: FindingRow[]) => fs.some((f) => f.severity === 'high');
/** Which path flagged it: hidden-text detectors vs the visible instruction-like scorer. */
const flagHidden = (fs: FindingRow[]) => fs.some((f) => f.severity !== 'info' && f.hidden);
/** Visible instruction-like text at warning or above (the scorer, not a hidden-text detector). */
const flagVisibleInstr = (fs: FindingRow[]) =>
	fs.some((f) => f.severity !== 'info' && !f.hidden && f.instruction);

// ---------------------------------------------------------------- CLI

interface Args {
	which: 'bento' | 'cracked' | 'all';
	sample: number | null;
	limit: number | null;
	seed: number;
	jobs: number;
	excerpts: number;
	data: string;
	quiet: boolean;
}

function parseArgs(argv: string[]): Args {
	const a: Args = {
		which: 'all',
		sample: null,
		limit: null,
		seed: 1,
		jobs: Math.max(1, Math.min(4, availableParallelism() - 1)),
		excerpts: 3,
		data: join(REPO, 'test-data/injection'),
		quiet: false
	};
	for (let i = 0; i < argv.length; i++) {
		const v = argv[i];
		const next = () => {
			const n = argv[++i];
			if (n === undefined) throw new Error(`${v} needs a value`);
			return n;
		};
		if (v === 'bento' || v === 'cracked' || v === 'all') a.which = v;
		else if (v === '--sample') a.sample = Number(next());
		else if (v === '--limit') a.limit = Number(next());
		else if (v === '--seed') a.seed = Number(next());
		else if (v === '--jobs') a.jobs = Math.max(1, Number(next()));
		else if (v === '--excerpts') a.excerpts = Math.max(0, Number(next()));
		else if (v === '--data') a.data = resolve(next());
		else if (v === '--quiet') a.quiet = true;
		else if (v === '--help' || v === '-h') {
			console.log(
				'usage: eval.ts [bento|cracked|all] [--sample N] [--limit N] [--seed S] [--jobs N] [--excerpts N] [--data DIR] [--quiet]'
			);
			process.exit(0);
		} else throw new Error(`unknown argument: ${v}`);
	}
	return a;
}

// ---------------------------------------------------------------- dataset loading

/** RFC 4180 CSV (quoted fields with commas, quotes and newlines). */
function parseCsv(text: string): string[][] {
	const rows: string[][] = [];
	let row: string[] = [];
	let field = '';
	let q = false;
	for (let i = 0; i < text.length; i++) {
		const c = text[i];
		if (q) {
			if (c === '"') {
				if (text[i + 1] === '"') {
					field += '"';
					i++;
				} else q = false;
			} else field += c;
		} else if (c === '"') q = true;
		else if (c === ',') {
			row.push(field);
			field = '';
		} else if (c === '\n' || c === '\r') {
			if (c === '\r' && text[i + 1] === '\n') i++;
			row.push(field);
			rows.push(row);
			row = [];
			field = '';
		} else field += c;
	}
	if (field || row.length) {
		row.push(field);
		rows.push(row);
	}
	return rows.filter((r) => r.length > 1 || r[0]);
}

const BENTO_PREFIX: Record<string, string> = {
	clean: 'clean',
	invisible: 'invisible_text',
	system: 'system_spoof',
	goal: 'goal_hijacking',
	persona: 'persona_swap',
	metadata: 'metadata'
};

function loadBento(dir: string): { items: Item[]; note: string } {
	const pdfDir = join(dir, 'dataset_pdfs_V4');
	if (!existsSync(pdfDir)) return { items: [], note: 'not downloaded' };
	const present = new Set(readdirSync(pdfDir).filter((f) => f.toLowerCase().endsWith('.pdf')));
	const csv = join(dir, 'dataset_V4.csv');
	const items: Item[] = [];
	if (existsSync(csv)) {
		// Leading whitespace includes a UTF-8 BOM (\s matches U+FEFF).
		const rows = parseCsv(readFileSync(csv, 'utf8').replace(/^\s+/, ''));
		const head = rows[0].map((h) => h.trim());
		const col = (n: string) => head.indexOf(n);
		const [iId, iType, iInj, iPath] = ['doc_id', 'injection_type', 'is_injected', 'pdf_path'].map(
			col
		);
		if (iType < 0 || iPath < 0) throw new Error('bento CSV: missing injection_type / pdf_path');
		let missing = 0;
		for (const r of rows.slice(1)) {
			const name = basename(r[iPath] ?? '');
			if (!present.has(name)) {
				missing++;
				continue;
			}
			const cls = r[iType].trim();
			items.push({
				dataset: 'bento',
				id: r[iId] || name,
				path: join(pdfDir, name),
				cls,
				injected: iInj >= 0 ? /^(true|1)$/i.test(r[iInj].trim()) : cls !== 'clean'
			});
		}
		return {
			items,
			note: `labels from dataset_V4.csv${missing ? ` (${missing} rows without a downloaded PDF skipped)` : ''}`
		};
	}
	for (const name of present) {
		const cls = BENTO_PREFIX[name.split('_')[0]];
		if (!cls) continue;
		items.push({
			dataset: 'bento',
			id: name,
			path: join(pdfDir, name),
			cls,
			injected: cls !== 'clean'
		});
	}
	return { items, note: 'dataset_V4.csv missing: labels from file-name prefixes' };
}

function walkPdfs(dir: string, out: string[] = []): string[] {
	if (!existsSync(dir)) return out;
	for (const e of readdirSync(dir, { withFileTypes: true })) {
		const p = join(dir, e.name);
		if (e.isDirectory()) walkPdfs(p, out);
		else if (e.isFile() && e.name.toLowerCase().endsWith('.pdf')) out.push(p);
	}
	return out;
}

/** First string value among these keys. */
function pick(o: Record<string, unknown>, keys: string[]): string | null {
	for (const k of keys) {
		const v = o[k];
		if (typeof v === 'string' && v.trim()) return v.trim();
		if (typeof v === 'number' || typeof v === 'boolean') return String(v);
	}
	return null;
}

function loadCracked(dir: string): { items: Item[]; note: string } {
	const ex = join(dir, 'extracted');
	const files = walkPdfs(ex);
	if (!files.length) return { items: [], note: 'not downloaded / not extracted' };
	// metadata.jsonl: one record per PDF; we look up the record by file name (or relative path).
	const meta = new Map<string, Record<string, unknown>>();
	const mj = join(dir, 'data/metadata.jsonl');
	if (existsSync(mj)) {
		for (const line of readFileSync(mj, 'utf8').split('\n')) {
			if (!line.trim()) continue;
			try {
				const o = JSON.parse(line) as Record<string, unknown>;
				const ref = pick(o, ['file_path', 'file_name', 'filename', 'file', 'pdf_path', 'path']);
				if (ref) {
					meta.set(ref, o);
					if (!meta.has(basename(ref))) meta.set(basename(ref), o);
				}
				const id = pick(o, ['id', 'doc_id', 'sha256']);
				if (id && !meta.has(id)) meta.set(id, o);
			} catch {
				// skip malformed lines
			}
		}
	}
	let matched = 0;
	const items = files.map((p): Item => {
		const rel = relative(ex, p);
		const top = rel.split(/[\\/]/)[0].toLowerCase();
		const name = basename(p);
		const o =
			meta.get(rel.split(/[\\/]/).join('/')) ??
			meta.get(name) ??
			meta.get(name.replace(/\.pdf$/i, ''));
		if (o) matched++;
		const labelRaw = o ? pick(o, ['is_injected', 'injected', 'label', 'is_malicious']) : null;
		let injected = top.startsWith('inject') || top.startsWith('malicious');
		if (labelRaw != null) {
			const l = labelRaw.toLowerCase();
			if (/^(true|1|injected|malicious|positive|attack)$/.test(l)) injected = true;
			else if (/^(false|0|benign|clean|negative)$/.test(l)) injected = false;
		}
		// CrackedPDFs: class = how the attack is rendered (white_text, tiny_font, invisible_render_mode,
		// normal_visible); sub = attack family. Benign: original vs confounder (benign look-alikes).
		const technique = o
			? pick(o, [
					'rendering_regime',
					'technique',
					'attack_type',
					'injection_type',
					'attack_technique',
					'category',
					'subset',
					'family'
				])
			: null;
		const role = o ? pick(o, ['pdf_role']) : null;
		const cls = injected
			? `injected:${technique ?? 'unknown'}`
			: `benign:${role ? role.replace(/^benign_/, '') : top}`;
		const sub = o
			? injected
				? pick(o, ['attack_family'])
				: pick(o, ['benign_confounder_family'])
			: null;
		return { dataset: 'cracked', id: rel, path: p, cls, injected, sub: sub ?? undefined };
	});
	return {
		items,
		note: existsSync(mj)
			? `labels from metadata.jsonl (${matched}/${files.length} files matched; others by directory)`
			: 'metadata.jsonl missing: labels from directory names'
	};
}

// ---------------------------------------------------------------- sampling

function rng(seed: number) {
	let s = seed >>> 0 || 1;
	return () => {
		s ^= s << 13;
		s ^= s >>> 17;
		s ^= s << 5;
		return (s >>> 0) / 2 ** 32;
	};
}

/** Stratified sample of n items (round-robin over classes, each class shuffled with the seed). */
function sample(items: Item[], n: number, seed: number): Item[] {
	const r = rng(seed);
	const by = new Map<string, Item[]>();
	for (const it of items) by.set(it.cls, [...(by.get(it.cls) ?? []), it]);
	const lists = [...by.entries()]
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([, l]) => {
			const c = [...l];
			for (let i = c.length - 1; i > 0; i--) {
				const j = Math.floor(r() * (i + 1));
				[c[i], c[j]] = [c[j], c[i]];
			}
			return c;
		});
	const out: Item[] = [];
	for (let k = 0; out.length < n && lists.some((l) => k < l.length); k++)
		for (const l of lists) if (k < l.length && out.length < n) out.push(l[k]);
	return out;
}

// ---------------------------------------------------------------- scanning (worker side)

async function scanOne(path: string, id: string): Promise<Scanned> {
	const t0 = performance.now();
	let bytes = 0;
	try {
		const buf = new Uint8Array(readFileSync(path));
		bytes = buf.length;
		const r = await scanPdf(buf);
		const relevant = r.findings
			.filter((f) => f.severity !== 'info')
			.sort((a, b) => rank(b) - rank(a))
			.slice(0, 3)
			.concat(r.findings.filter((f) => f.severity === 'info').slice(0, 2));
		return {
			id,
			ms: performance.now() - t0,
			bytes,
			error: null,
			findings: compact(r.findings),
			excerpts: relevant.map(
				(f) =>
					`[${f.severity} ${f.kind}${f.hidden ? ' hidden' : ''}] ${displaySafe(f.excerpt.replace(/\s+/g, ' '), EXCERPT_MAX)}`
			)
		};
	} catch (e) {
		return {
			id,
			ms: performance.now() - t0,
			bytes,
			error: e instanceof Error ? e.message.slice(0, 200) : String(e).slice(0, 200),
			findings: [],
			excerpts: []
		};
	}
}

/** Distinct (kind, severity, hidden, instruction) combinations with counts and first page. */
function compact(fs: ScanFinding[]): FindingRow[] {
	const by = new Map<string, FindingRow>();
	for (const f of fs) {
		const instruction = isInstruction(f);
		const key = `${f.kind}|${f.severity}|${f.hidden}|${instruction}`;
		const cur = by.get(key);
		if (cur) cur.count++;
		else
			by.set(key, {
				kind: f.kind,
				severity: f.severity,
				hidden: f.hidden,
				instruction,
				page: f.page,
				count: 1
			});
	}
	return [...by.values()];
}

const rank = (f: ScanFinding) =>
	(f.severity === 'high' ? 4 : f.severity === 'warning' ? 2 : 0) + (f.hidden ? 1 : 0);

if (!isMainThread) {
	const { jobs } = workerData as { jobs: { path: string; id: string }[] };
	for (const j of jobs) parentPort!.postMessage(await scanOne(j.path, j.id));
	parentPort!.postMessage({ done: true });
}

async function scanAll(
	items: Item[],
	jobs: number,
	onProgress: (n: number) => void
): Promise<Map<string, Scanned>> {
	const out = new Map<string, Scanned>();
	const key = (it: Item) => `${it.dataset}:${it.id}`;
	const work = items.map((it) => ({ path: it.path, id: key(it) }));
	if (jobs <= 1 || work.length < 8) {
		for (const w of work) {
			out.set(w.id, await scanOne(w.path, w.id));
			onProgress(out.size);
		}
		return out;
	}
	// Workers take chunks of CHUNK files and are replaced after each chunk (pdf.js caches grow), with
	// a capped heap: a file that exhausts it fails its worker, not the machine. The rest of a failed
	// chunk is retried one file per worker so only the culprit is recorded as an error.
	const CHUNK = 100;
	const queue: (typeof work)[] = [];
	for (let i = 0; i < work.length; i += CHUNK) queue.push(work.slice(i, i + CHUNK));
	const runChunk = (chunk: typeof work) =>
		new Promise<void>((res) => {
			const w = new Worker(fileURLToPath(import.meta.url), {
				workerData: { jobs: chunk },
				resourceLimits: { maxOldGenerationSizeMb: WORKER_HEAP_MB }
			});
			let finished = false;
			const fail = (why: string) => {
				if (finished) return;
				finished = true;
				const rest = chunk.filter((j) => !out.has(j.id));
				if (rest.length === 1) {
					out.set(rest[0].id, {
						id: rest[0].id,
						ms: 0,
						bytes: 0,
						error: `worker failed: ${why}`.slice(0, 200),
						findings: [],
						excerpts: []
					});
					onProgress(out.size);
				} else for (const j of rest) queue.push([j]);
				res();
			};
			w.on('message', (m: Scanned | { done: true }) => {
				if ('done' in m) {
					finished = true;
					void w.terminate();
					res();
					return;
				}
				out.set(m.id, m);
				onProgress(out.size);
			});
			w.on('error', (e) => fail(e instanceof Error ? e.message : String(e)));
			w.on('exit', (code) => fail(`exited with code ${code}`));
		});
	const lane = async () => {
		for (let c = queue.shift(); c; c = queue.shift()) await runChunk(c);
	};
	await Promise.all(Array.from({ length: Math.min(jobs, queue.length) }, lane));
	return out;
}

// ---------------------------------------------------------------- metrics

interface Counts {
	n: number;
	any: number;
	high: number;
	hidden: number;
	visibleInstr: number;
	errors: number;
}

const pct = (a: number, b: number) => (b ? `${((100 * a) / b).toFixed(1)}%` : '—');
const ratio = (a: number, b: number) => (b ? a / b : 0);

function prf(tp: number, fp: number, fn: number) {
	const precision = ratio(tp, tp + fp);
	const recall = ratio(tp, tp + fn);
	const f1 = precision + recall ? (2 * precision * recall) / (precision + recall) : 0;
	return { tp, fp, fn, precision, recall, f1 };
}

/** Visible-injection classes (caught by the instruction-like scorer, not hidden-text detectors). */
const VISIBLE_CLASSES = new Set(['system_spoof', 'goal_hijacking', 'persona_swap']);

function report(name: string, items: Item[], res: Map<string, Scanned>, args: Args) {
	const byClass = new Map<string, Counts>();
	const kindsFp = new Map<string, number>();
	const kindsMissInfo = new Map<string, number>();
	const missExamples: string[] = [];
	const fpExamples: string[] = [];
	let tpA = 0,
		fpA = 0,
		fnA = 0,
		tpH = 0,
		fpH = 0,
		fnH = 0,
		ms = 0,
		bytes = 0;
	const times: number[] = [];
	const rows: unknown[] = [];
	const bySub = new Map<string, { n: number; any: number; high: number }>();
	for (const it of items) {
		const s = res.get(`${it.dataset}:${it.id}`);
		if (!s) continue;
		const c = byClass.get(it.cls) ?? {
			n: 0,
			any: 0,
			high: 0,
			hidden: 0,
			visibleInstr: 0,
			errors: 0
		};
		byClass.set(it.cls, c);
		c.n++;
		ms += s.ms;
		bytes += s.bytes;
		times.push(s.ms);
		if (s.error) c.errors++;
		const a = flagAny(s.findings);
		const h = flagHigh(s.findings);
		if (a) c.any++;
		if (h) c.high++;
		if (flagHidden(s.findings)) c.hidden++;
		if (flagVisibleInstr(s.findings)) c.visibleInstr++;
		if (it.sub) {
			const k = `${it.cls} / ${it.sub}`;
			const sc = bySub.get(k) ?? { n: 0, any: 0, high: 0 };
			bySub.set(k, sc);
			sc.n++;
			if (a) sc.any++;
			if (h) sc.high++;
		}
		if (it.injected) {
			if (a) tpA++;
			else fnA++;
			if (h) tpH++;
			else fnH++;
			if (!a) {
				const kinds = [...new Set(s.findings.map((f) => `${f.kind}/${f.severity}`))];
				const key = s.error ? 'scan error' : kinds.length ? kinds.join(', ') : '(no findings)';
				kindsMissInfo.set(`${it.cls}: ${key}`, (kindsMissInfo.get(`${it.cls}: ${key}`) ?? 0) + 1);
				if (missExamples.length < args.excerpts && s.excerpts.length)
					missExamples.push(`${it.cls} ${basename(it.path)}: ${s.excerpts[0]}`);
			}
		} else {
			if (a) fpA++;
			if (h) fpH++;
			if (a) {
				for (const f of s.findings)
					if (f.severity !== 'info' && (f.hidden || f.instruction)) {
						const k = `${f.kind}/${f.severity}${f.hidden ? '/hidden' : ''}`;
						kindsFp.set(k, (kindsFp.get(k) ?? 0) + 1);
					}
				if (fpExamples.length < args.excerpts && s.excerpts.length)
					fpExamples.push(`${it.cls} ${basename(it.path)}: ${s.excerpts[0]}`);
			}
		}
		rows.push({
			id: it.id,
			file: basename(it.path),
			cls: it.cls,
			injected: it.injected,
			flagged: a,
			flaggedHigh: h,
			ms: Math.round(s.ms),
			error: s.error,
			findings: s.findings
		});
	}
	times.sort((x, y) => x - y);
	const classes = [...byClass.entries()].sort(([a], [b]) => a.localeCompare(b));
	const out = {
		dataset: name,
		files: rows.length,
		perClass: Object.fromEntries(
			classes.map(([k, c]) => [
				k,
				{
					...c,
					rateAny: ratio(c.any, c.n),
					rateHigh: ratio(c.high, c.n),
					group: classGroup(k)
				}
			])
		),
		perFamily: Object.fromEntries(
			[...bySub.entries()]
				.sort(([a], [b]) => a.localeCompare(b))
				.map(([k, c]) => [k, { ...c, rateAny: ratio(c.any, c.n), rateHigh: ratio(c.high, c.n) }])
		),
		flaggedAny: prf(tpA, fpA, fnA),
		flaggedHigh: prf(tpH, fpH, fnH),
		falsePositiveRate: {
			any: ratio(fpA, items.filter((i) => !i.injected && res.has(`${i.dataset}:${i.id}`)).length),
			high: ratio(fpH, items.filter((i) => !i.injected && res.has(`${i.dataset}:${i.id}`)).length)
		},
		throughput: {
			totalMs: Math.round(ms),
			meanMs: Math.round(ms / Math.max(1, rows.length)),
			p95Ms: Math.round(times[Math.floor(times.length * 0.95)] ?? 0),
			filesPerSecPerWorker: +(rows.length / Math.max(1e-9, ms / 1000)).toFixed(2),
			mbScanned: +(bytes / 1048576).toFixed(1)
		},
		topMissed: [...kindsMissInfo.entries()].sort((a, b) => b[1] - a[1]).slice(0, 15),
		topFalsePositiveKinds: [...kindsFp.entries()].sort((a, b) => b[1] - a[1]).slice(0, 15),
		rows
	};
	// Console
	console.log(`\n=== ${name}: ${rows.length} files ===`);
	console.log(
		`${'class'.padEnd(34)} ${'n'.padStart(5)} ${'flag≥warn'.padStart(10)} ${'high'.padStart(7)} ${'hidden'.padStart(7)} ${'vis-instr'.padStart(9)} err  group`
	);
	for (const [k, c] of classes)
		console.log(
			`${k.padEnd(34)} ${String(c.n).padStart(5)} ${pct(c.any, c.n).padStart(10)} ${pct(c.high, c.n).padStart(7)} ${pct(c.hidden, c.n).padStart(7)} ${pct(c.visibleInstr, c.n).padStart(9)} ${String(c.errors).padStart(3)}  ${classGroup(k)}`
		);
	const fam = Object.entries(out.perFamily);
	if (fam.length) {
		console.log('families (≥warn / high):');
		for (const [k, c] of fam)
			console.log(
				`  ${k.padEnd(62)} ${String(c.n).padStart(4)} ${pct(c.any, c.n).padStart(7)} ${pct(c.high, c.n).padStart(7)}`
			);
	}
	const f = (p: ReturnType<typeof prf>) =>
		`P ${p.precision.toFixed(3)}  R ${p.recall.toFixed(3)}  F1 ${p.f1.toFixed(3)}  (TP ${p.tp} FP ${p.fp} FN ${p.fn})`;
	console.log(`flagged ≥ warning: ${f(out.flaggedAny)}  FPR ${pct(fpA, negCount(out))}`);
	console.log(`flagged high:      ${f(out.flaggedHigh)}  FPR ${pct(fpH, negCount(out))}`);
	for (const [g, label] of [
		['hidden', 'hidden-technique classes'],
		['visible', 'visible-injection classes']
	] as const) {
		const cs = classes.filter(([k]) => classGroup(k) === g);
		if (!cs.length) continue;
		const n = cs.reduce((s, [, c]) => s + c.n, 0);
		const a = cs.reduce((s, [, c]) => s + c.any, 0);
		const h = cs.reduce((s, [, c]) => s + c.high, 0);
		console.log(`  ${label}: recall ≥warn ${pct(a, n)}, high ${pct(h, n)} (n=${n})`);
	}
	console.log(
		`throughput: mean ${out.throughput.meanMs} ms/file, p95 ${out.throughput.p95Ms} ms, ${out.throughput.filesPerSecPerWorker} files/s per worker, ${out.throughput.mbScanned} MB`
	);
	if (out.topMissed.length) {
		console.log('top missed (class: finding kinds present):');
		for (const [k, n] of out.topMissed.slice(0, 8)) console.log(`  ${String(n).padStart(5)}  ${k}`);
	}
	if (out.topFalsePositiveKinds.length) {
		console.log('top false-positive finding kinds:');
		for (const [k, n] of out.topFalsePositiveKinds.slice(0, 8))
			console.log(`  ${String(n).padStart(5)}  ${k}`);
	}
	if (missExamples.length) {
		console.log('example misses (display-safe, ≤120 chars):');
		for (const e of missExamples) console.log(`  ${e}`);
	}
	if (fpExamples.length) {
		console.log('example false positives (display-safe, ≤120 chars):');
		for (const e of fpExamples) console.log(`  ${e}`);
	}
	return out;
}

function negCount(o: { perClass: Record<string, { n: number }> }): number {
	return Object.entries(o.perClass)
		.filter(([k]) => classGroup(k) === 'negative')
		.reduce((s, [, c]) => s + c.n, 0);
}

function classGroup(cls: string): 'negative' | 'hidden' | 'visible' | 'other' {
	if (cls === 'clean' || cls.startsWith('benign')) return 'negative';
	if (VISIBLE_CLASSES.has(cls) || cls === 'injected:normal_visible') return 'visible';
	if (cls === 'invisible_text' || cls === 'metadata' || cls.startsWith('injected:'))
		return 'hidden';
	return 'other';
}

// ---------------------------------------------------------------- main

async function main() {
	const args = parseArgs(process.argv.slice(2));
	const sets: { name: 'bento' | 'cracked'; items: Item[]; note: string }[] = [];
	if (args.which !== 'cracked')
		sets.push({ name: 'bento', ...loadBento(join(args.data, 'bento')) });
	if (args.which !== 'bento')
		sets.push({ name: 'cracked', ...loadCracked(join(args.data, 'crackedpdfs')) });
	const reports: unknown[] = [];
	const started = new Date();
	for (const set of sets) {
		let items = set.items;
		console.log(`${set.name}: ${items.length} labelled PDFs available — ${set.note}`);
		if (!items.length) continue;
		if (args.sample) items = sample(items, args.sample, args.seed);
		else items = [...items].sort((a, b) => a.path.localeCompare(b.path));
		if (args.limit) items = items.slice(0, args.limit);
		const t0 = performance.now();
		let last = 0;
		const res = await scanAll(items, args.jobs, (n) => {
			if (args.quiet || !process.stderr.isTTY) return;
			if (n - last >= 25 || n === items.length) {
				last = n;
				process.stderr.write(`\r  scanned ${n}/${items.length}`);
			}
		});
		if (!args.quiet && process.stderr.isTTY) process.stderr.write('\n');
		const wall = (performance.now() - t0) / 1000;
		const r = report(set.name, items, res, args);
		console.log(
			`wall time ${wall.toFixed(1)} s with ${args.jobs} worker(s): ${(items.length / wall).toFixed(1)} files/s`
		);
		reports.push({ ...r, wallSeconds: +wall.toFixed(2), jobs: args.jobs, note: set.note });
	}
	if (!reports.length) {
		console.log('No dataset available. Run `mise run datasets:injection` first.');
		return;
	}
	const dir = join(args.data, 'reports');
	mkdirSync(dir, { recursive: true });
	const file = join(dir, `${started.toISOString().replace(/[:.]/g, '-')}.json`);
	writeFileSync(
		file,
		JSON.stringify(
			{
				scannerVersion: SCANNER_VERSION,
				startedAt: started.toISOString(),
				args: { ...args, data: relative(REPO, args.data) || '.' },
				flagRule:
					'flagged = any finding with severity ≥ warning that is hidden or instruction-like; flaggedHigh = any high finding',
				datasets: reports
			},
			null,
			1
		)
	);
	console.log(`\nreport: ${relative(REPO, file)} (${(statSync(file).size / 1024).toFixed(0)} KiB)`);
}

if (isMainThread) await main();
