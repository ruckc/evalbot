// Background compile jobs (POST /api/rubrics/[id]/compile): visible in GET /api/queue as kind 'compile'
// items and cancellable through an AbortSignal handed to compileCriterion.
import { compileCriterion } from './compile';
import { notifyQueueChanged, registerQueueSource } from './queueEvents';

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
	/** Number of the batch it was started with; jobs of one batch run in order. */
	batch: number;
}

export const compileKey = (criterionId: string) => `compile:${criterionId}`;

class CompileJobs {
	private jobs = new Map<string, CompileJob>();
	private batches = 0;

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
	 * Queue compiles of `criterionIds` (already-queued/running ones are skipped) and run them with
	 * `concurrency` workers. Returns the accepted criterion ids and a promise for the whole batch.
	 */
	start(
		rubricId: string,
		criterionIds: string[],
		concurrency = 2
	): { accepted: string[]; done: Promise<void> } {
		const batch = ++this.batches;
		const mine: CompileJob[] = [];
		for (const criterionId of criterionIds) {
			const key = compileKey(criterionId);
			if (this.jobs.get(key)?.controller.signal.aborted === false) continue;
			const job: CompileJob = {
				key,
				rubricId,
				criterionId,
				status: 'queued',
				picked: false,
				enqueuedAt: new Date().toISOString(),
				startedAt: null,
				requestId: null,
				controller: new AbortController(),
				batch
			};
			this.jobs.set(key, job);
			mine.push(job);
		}
		if (!mine.length) return { accepted: [], done: Promise.resolve() };
		notifyQueueChanged();
		const todo = [...mine];
		const worker = async () => {
			for (let job = todo.shift(); job; job = todo.shift()) {
				if (job.controller.signal.aborted) continue; // cancelled while queued (already removed)
				job.picked = true;
				notifyQueueChanged();
				try {
					await compileCriterion(job.rubricId, job.criterionId, job.controller.signal, {
						onRequest: (id) => {
							job.status = 'running';
							job.startedAt ??= new Date().toISOString();
							job.requestId = id;
							notifyQueueChanged();
						}
					});
				} catch (err) {
					if (!job.controller.signal.aborted) console.error('[compile]', job.criterionId, err);
				} finally {
					if (this.jobs.get(job.key) === job) this.jobs.delete(job.key);
					notifyQueueChanged();
				}
			}
		};
		const n = Math.max(1, Math.min(concurrency, mine.length));
		const done = Promise.all(Array.from({ length: n }, worker)).then(() => undefined);
		return { accepted: mine.map((j) => j.criterionId), done };
	}

	/** Cancel matching jobs: queued ones are dropped, picked ones aborted. Returns how many. */
	cancelWhere(pred: (j: CompileJob) => boolean): number {
		let n = 0;
		for (const job of [...this.jobs.values()]) {
			if (job.controller.signal.aborted || !pred(job)) continue;
			job.controller.abort();
			if (!job.picked) this.jobs.delete(job.key); // a picked job is removed when its call settles
			n++;
		}
		if (n) notifyQueueChanged();
		return n;
	}
}

const KEY = Symbol.for('evalbot.compileJobs');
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
