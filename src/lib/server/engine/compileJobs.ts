// Background compile jobs (POST /api/rubrics/[id]/compile): visible in GET /api/queue as kind 'compile'
// items and cancellable through an AbortSignal handed to compileCriterion. Persisted as queue_items
// (kind 'compile'); paused with the rest of the queue; recovered at startup.
import { randomUUID } from 'node:crypto';
import { tx } from '#lib/server/db';
import { compileCriterion } from './compile';
import { notifyQueueChanged, registerQueueSource } from './queueEvents';
import { QueueShutdown } from './queue';
import * as store from './queueStore';

export interface CompileJob {
	/** "compile:<criterionId>" */
	key: string;
	rubricId: string;
	criterionId: string;
	/** 'queued' until its LLM request starts (picked jobs may still wait for a provider slot). */
	status: 'queued' | 'running';
	/** A worker took it: it is waiting for the assistant provider's slot or running. */
	picked: boolean;
	enqueuedAt: string;
	startedAt: string | null;
	requestId: string | null;
	controller: AbortController;
	/** Batch it was started with; jobs of one batch run in order with `concurrency` workers. */
	batch: string;
	concurrency: number;
	/** Persisted queue order. */
	seq: number;
}

export const compileKey = (criterionId: string) => `compile:${criterionId}`;

class CompileJobs {
	/** Insertion order = queue (seq) order. */
	private jobs = new Map<string, CompileJob>();
	private scheduled = false;
	private stopped = false;
	private settleWaiters: (() => void)[] = [];

	/** Live (not cancelled) jobs in queue order. */
	list(): CompileJob[] {
		return [...this.jobs.values()].filter((j) => !j.controller.signal.aborted);
	}

	counts() {
		let queued = 0;
		let running = 0;
		for (const j of this.list()) {
			if (j.status === 'running') running++;
			else queued++;
		}
		return { queued, running };
	}

	/**
	 * Queue compiles of `criterionIds` (already-queued/running ones are skipped); they run with
	 * `concurrency` workers (unless the queue is paused). Returns the accepted criterion ids.
	 */
	start(rubricId: string, criterionIds: string[], concurrency = 2): { accepted: string[] } {
		const batch = randomUUID();
		const fresh = [...new Set(criterionIds)].filter(
			(id) => this.jobs.get(compileKey(id))?.controller.signal.aborted !== false
		);
		if (!fresh.length) return { accepted: [] };
		const enqueuedAt = new Date().toISOString();
		const n = Math.max(1, Math.min(concurrency, fresh.length));
		const added = tx(() =>
			fresh.map((criterionId) => {
				const key = compileKey(criterionId);
				const seq = store.insertQueueItem({
					key,
					kind: 'compile',
					rubricId,
					criterionId,
					enqueuedAt,
					options: { batch, concurrency: n }
				});
				return { key, criterionId, seq };
			})
		);
		for (const a of added) {
			this.add({
				key: a.key,
				rubricId,
				criterionId: a.criterionId,
				enqueuedAt,
				batch,
				concurrency: n,
				seq: a.seq
			});
		}
		notifyQueueChanged();
		this.schedule();
		return { accepted: added.map((a) => a.criterionId) };
	}

	/** Startup: load persisted compile items (seq order). Returns how many. */
	restore(items: store.StoredQueueItem[]): number {
		let n = 0;
		for (const it of items) {
			if (this.jobs.get(it.key)?.controller.signal.aborted === false) continue;
			if (!it.criterionId) continue;
			this.add({
				key: it.key,
				rubricId: it.rubricId,
				criterionId: it.criterionId,
				enqueuedAt: it.enqueuedAt,
				batch: it.options.batch ?? `restored:${it.key}`,
				concurrency: Math.max(1, Number(it.options.concurrency) || 1),
				seq: it.seq
			});
			n++;
		}
		if (n) {
			notifyQueueChanged();
			this.schedule();
		}
		return n;
	}

	/** Re-check what can start (e.g. after resume). */
	kick(): void {
		notifyQueueChanged();
		this.schedule();
	}

	/** Server shutdown: start nothing more; abort picked jobs, leaving their items for recovery. */
	shutdown(): number {
		this.stopped = true;
		let n = 0;
		for (const j of this.jobs.values()) {
			if (!j.picked || j.controller.signal.aborted) continue;
			j.controller.abort(new QueueShutdown());
			n++;
		}
		return n;
	}

	/** Resolves when no job is picked (queued ones may remain, e.g. while paused). */
	async settled(): Promise<void> {
		while ([...this.jobs.values()].some((j) => j.picked)) {
			await new Promise<void>((r) => this.settleWaiters.push(r));
		}
	}

	/** Cancel matching jobs: queued ones are dropped, picked ones aborted. Returns how many. */
	cancelWhere(pred: (j: CompileJob) => boolean): number {
		let n = 0;
		for (const job of [...this.jobs.values()]) {
			if (job.controller.signal.aborted || !pred(job)) continue;
			job.controller.abort();
			if (!job.picked) {
				// a picked job is removed when its call settles
				this.jobs.delete(job.key);
				store.deleteQueueItem(job.key, job.seq);
			}
			n++;
		}
		if (n) notifyQueueChanged();
		return n;
	}

	private add(j: Omit<CompileJob, 'status' | 'picked' | 'startedAt' | 'requestId' | 'controller'>) {
		this.jobs.delete(j.key); // a settling (aborted) job with the same key: the new one goes last
		this.jobs.set(j.key, {
			...j,
			status: 'queued',
			picked: false,
			startedAt: null,
			requestId: null,
			controller: new AbortController()
		});
	}

	private schedule() {
		if (this.scheduled) return;
		this.scheduled = true;
		queueMicrotask(() => {
			this.scheduled = false;
			this.pump();
		});
	}

	private pump() {
		if (this.stopped || store.isQueuePaused()) return;
		const picked = new Map<string, number>();
		for (const j of this.jobs.values())
			if (j.picked) picked.set(j.batch, (picked.get(j.batch) ?? 0) + 1);
		for (const j of [...this.jobs.values()]) {
			if (j.picked || j.controller.signal.aborted) continue;
			const used = picked.get(j.batch) ?? 0;
			if (used >= j.concurrency) continue;
			picked.set(j.batch, used + 1);
			this.run(j);
		}
	}

	private run(job: CompileJob) {
		job.picked = true;
		try {
			store.markQueueItemRunning(job.key);
		} catch (err) {
			console.error('[compile] could not mark the item running', err);
		}
		notifyQueueChanged();
		void compileCriterion(job.rubricId, job.criterionId, job.controller.signal, {
			onRequest: (id) => {
				job.status = 'running';
				job.startedAt ??= new Date().toISOString();
				job.requestId = id;
				notifyQueueChanged();
			}
		})
			.catch((err) => {
				if (!job.controller.signal.aborted) console.error('[compile]', job.criterionId, err);
			})
			.finally(() => {
				const shutdown = job.controller.signal.reason instanceof QueueShutdown;
				try {
					if (!shutdown) store.deleteQueueItem(job.key, job.seq);
				} catch (err) {
					console.error('[compile] could not remove the item', err);
				}
				job.picked = false;
				if (this.jobs.get(job.key) === job) this.jobs.delete(job.key);
				const w = this.settleWaiters;
				this.settleWaiters = [];
				for (const r of w) r();
				notifyQueueChanged();
				this.schedule();
			});
	}
}

const KEY = Symbol.for('evalbot.compileJobs.v2');
type G = typeof globalThis & { [KEY]?: CompileJobs };

export function compileJobs(): CompileJobs {
	const g = globalThis as G;
	if (!g[KEY]) {
		const jobs = new CompileJobs();
		g[KEY] = jobs;
		registerQueueSource('compile', () => jobs.counts());
	}
	return g[KEY];
}

/** Start background compiles; see CompileJobs.start. */
export function startCompileJobs(rubricId: string, criterionIds: string[], concurrency = 2) {
	return compileJobs().start(rubricId, criterionIds, concurrency);
}

/** Startup: load persisted compile items into the scheduler. */
export function restoreCompileJobs(): number {
	return compileJobs().restore(store.listStoredQueueItems('compile'));
}

/** Test helper: forget the in-memory jobs (a "restart" re-creates them from the database). */
export function resetCompileJobsForTests(): void {
	delete (globalThis as G)[KEY];
}
