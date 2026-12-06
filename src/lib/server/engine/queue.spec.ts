import { describe, expect, it } from 'vitest';
import { GradingQueue, type Cell, type CellOutcome, type QueueStatus } from './queue';
import { ProviderSlots, withProviderSlot } from './slots';

const cell = (judgeId: string, n: number, rubricId = 'r1'): Cell => ({
	rubricId,
	documentId: `d${n}`,
	criterionId: 'c1',
	judgeId
});

function deferred() {
	let resolve!: (v: CellOutcome) => void;
	const promise = new Promise<CellOutcome>((r) => (resolve = r));
	return { promise, resolve };
}

describe('GradingQueue', () => {
	it('respects global and per-provider concurrency', async () => {
		let active = 0;
		let maxActive = 0;
		const perJudge = new Map<string, number>();
		const perJudgeMax = new Map<string, number>();
		const q = new GradingQueue({
			globalConcurrency: () => 3,
			providerOf: (j) => j,
			providerConcurrency: (p) => (p === 'local' ? 1 : 2),
			run: async (c) => {
				active++;
				maxActive = Math.max(maxActive, active);
				perJudge.set(c.judgeId, (perJudge.get(c.judgeId) ?? 0) + 1);
				perJudgeMax.set(
					c.judgeId,
					Math.max(perJudgeMax.get(c.judgeId) ?? 0, perJudge.get(c.judgeId)!)
				);
				await new Promise((r) => setTimeout(r, 5));
				active--;
				perJudge.set(c.judgeId, perJudge.get(c.judgeId)! - 1);
				return 'done';
			}
		});
		const cells = Array.from({ length: 6 }, (_, i) => [cell('local', i), cell('cloud', i)]).flat();
		expect(q.enqueue(cells)).toHaveLength(12);
		await q.idle();
		expect(maxActive).toBe(3);
		expect(perJudgeMax.get('local')).toBe(1);
		expect(perJudgeMax.get('cloud')).toBe(2);
		expect(q.status('r1')).toEqual({ queued: 0, running: 0, done: 12, failed: 0 });
	});

	it('dedupes identical pending cells and counts failures', async () => {
		const q = new GradingQueue({
			globalConcurrency: () => 1,
			providerOf: () => 'p',
			providerConcurrency: () => 1,
			run: (c) =>
				c.documentId === 'd1' ? Promise.reject(new Error('boom')) : Promise.resolve('done')
		});
		expect(q.enqueue([cell('j', 0), cell('j', 0), cell('j', 1)])).toHaveLength(2);
		expect(q.enqueue([cell('j', 1)])).toHaveLength(0);
		await q.idle();
		expect(q.status('r1')).toEqual({ queued: 0, running: 0, done: 1, failed: 1 });
	});

	it('cancel drops pending, aborts running, and emits status', async () => {
		const statuses: QueueStatus[] = [];
		const dropped: Cell[] = [];
		const gates: ReturnType<typeof deferred>[] = [];
		const q = new GradingQueue({
			globalConcurrency: () => 1,
			providerOf: () => 'p',
			providerConcurrency: () => 1,
			onStatus: (_r, s) => statuses.push(s),
			onDropped: (c) => dropped.push(c),
			run: (_c, signal) => {
				const d = deferred();
				gates.push(d);
				signal.addEventListener('abort', () => d.resolve('cancelled'));
				return d.promise;
			}
		});
		q.enqueue([cell('j', 0), cell('j', 1), cell('j', 2)]);
		await Promise.resolve();
		await Promise.resolve();
		expect(q.status('r1')).toMatchObject({ queued: 2, running: 1 });
		q.cancel('r1');
		await q.idle();
		expect(dropped.map((c) => c.documentId)).toEqual(['d1', 'd2']);
		expect(q.status('r1')).toEqual({ queued: 0, running: 0, done: 0, failed: 0 });
		expect(statuses.at(-1)).toEqual({ queued: 0, running: 0, done: 0, failed: 0 });
		expect(gates).toHaveLength(1);
	});

	it('does not run the same cell twice concurrently', async () => {
		let concurrentSame = 0;
		let running = 0;
		const q = new GradingQueue({
			globalConcurrency: () => 4,
			providerOf: () => 'p',
			providerConcurrency: () => 4,
			run: async () => {
				running++;
				concurrentSame = Math.max(concurrentSame, running);
				await new Promise((r) => setTimeout(r, 5));
				running--;
				return 'done';
			}
		});
		q.enqueue([cell('j', 0)]);
		await new Promise((r) => setTimeout(r, 1));
		q.enqueue([cell('j', 0)]); // re-queued while running
		await q.idle();
		expect(concurrentSame).toBe(1);
		expect(q.status('r1').done).toBe(2);
	});

	it('resets counters when a new batch starts after idle', async () => {
		const q = new GradingQueue({
			globalConcurrency: () => 2,
			providerOf: () => 'p',
			providerConcurrency: () => 2,
			run: () => Promise.resolve('done')
		});
		q.enqueue([cell('j', 0)]);
		await q.idle();
		q.enqueue([cell('j', 1), cell('j', 2)]);
		await q.idle();
		expect(q.status('r1')).toEqual({ queued: 0, running: 0, done: 2, failed: 0 });
	});

	it('judges sharing a provider share its slots', async () => {
		const active = new Map<string, number>();
		let maxShared = 0;
		const q = new GradingQueue({
			globalConcurrency: () => 10,
			providerOf: (j) => (j === 'other' ? 'p2' : 'p1'),
			providerConcurrency: (p) => (p === 'p1' ? 2 : 5),
			run: async (c) => {
				const pid = c.judgeId === 'other' ? 'p2' : 'p1';
				active.set(pid, (active.get(pid) ?? 0) + 1);
				if (pid === 'p1') maxShared = Math.max(maxShared, active.get(pid)!);
				await new Promise((r) => setTimeout(r, 5));
				active.set(pid, active.get(pid)! - 1);
				return 'done';
			}
		});
		const cells = Array.from({ length: 4 }, (_, i) => [
			cell('strict', i),
			cell('lenient', i),
			cell('other', i)
		]).flat();
		q.enqueue(cells);
		await q.idle();
		expect(maxShared).toBe(2);
		expect(q.status('r1').done).toBe(12);
	});

	it('external (compile/chat) slot holders get the next free slot before queued cells', async () => {
		const slots = new ProviderSlots();
		const order: string[] = [];
		const q = new GradingQueue({
			slots,
			globalConcurrency: () => 4,
			providerOf: () => 'p',
			providerConcurrency: () => 1,
			run: async (c) => {
				order.push(`cell:${c.documentId}`);
				await new Promise((r) => setTimeout(r, 5));
				return 'done';
			}
		});
		q.enqueue([cell('j', 0), cell('j', 1)]);
		await Promise.resolve();
		await Promise.resolve();
		expect(slots.used('p')).toBe(1);
		const chat = withProviderSlot(
			'p',
			() => 1,
			async () => {
				order.push('chat');
				await new Promise((r) => setTimeout(r, 5));
			},
			undefined,
			slots
		);
		await chat;
		await q.idle();
		expect(order).toEqual(['cell:d0', 'chat', 'cell:d1']);
		expect(slots.used('p')).toBe(0);
	});

	describe('introspection', () => {
		const hang = () => {
			const gates: ((o: CellOutcome) => void)[] = [];
			const run = (_c: Cell, signal: AbortSignal, onRequest: (id: string) => void) =>
				new Promise<CellOutcome>((resolve) => {
					onRequest(`req-${gates.length}`);
					gates.push(resolve);
					signal.addEventListener('abort', () => resolve('cancelled'));
				});
			return { gates, run };
		};
		const flush = async () => {
			for (let i = 0; i < 3; i++) await Promise.resolve();
		};

		it('lists pending cells in order with provider blockers, and running cells with request ids', async () => {
			const { run } = hang();
			const changes: number[] = [];
			const q = new GradingQueue({
				globalConcurrency: () => 4,
				providerOf: (j) => j,
				providerConcurrency: () => 1,
				onChange: () => changes.push(1),
				run
			});
			q.enqueue([cell('a', 0), cell('a', 1), cell('b', 0), cell('a', 2)]);
			await flush();
			const pending = q.pendingCells();
			expect(pending.map((p) => `${p.cell.judgeId}${p.cell.documentId}`)).toEqual(['ad1', 'ad2']);
			expect(pending[0].blocker).toEqual({
				kind: 'provider',
				providerId: 'a',
				used: 1,
				limit: 1,
				waiting: 0
			});
			expect(pending[0].enqueuedAt).toMatch(/^\d{4}-/);
			const running = q.runningCells();
			expect(running.map((r) => r.cell.judgeId)).toEqual(['a', 'b']);
			expect(running.map((r) => r.requestId)).toEqual(['req-0', 'req-1']);
			expect(running[0].startedAt).toMatch(/^\d{4}-/);
			expect(q.counts()).toEqual({ queued: 2, running: 2 });
			expect(changes.length).toBeGreaterThan(0);
			q.cancelWhere(() => true);
			await q.idle();
		});

		it('reports the global limit before provider slots', async () => {
			const { run } = hang();
			const q = new GradingQueue({
				globalConcurrency: () => 2,
				providerOf: (j) => j,
				providerConcurrency: () => 4,
				run
			});
			q.enqueue([cell('a', 0), cell('b', 0), cell('a', 1)]);
			await flush();
			expect(q.pendingCells().map((p) => p.blocker)).toEqual([
				{ kind: 'global', used: 2, limit: 2 }
			]);
			q.cancelWhere(() => true);
			await q.idle();
		});

		it('cancelWhere drops matching pending cells and aborts matching running ones', async () => {
			const { run } = hang();
			const dropped: string[] = [];
			const q = new GradingQueue({
				globalConcurrency: () => 1,
				providerOf: () => 'p',
				providerConcurrency: () => 1,
				onDropped: (c) => dropped.push(c.documentId),
				run
			});
			q.enqueue([cell('j', 0), cell('j', 1), cell('j', 2), cell('j', 3, 'r2')]);
			await flush();
			expect(q.cancelWhere((c) => c.documentId === 'd2')).toBe(1);
			expect(dropped).toEqual(['d2']);
			expect(q.cancelWhere((c) => c.rubricId === 'r1')).toBe(2); // d1 pending + d0 running
			await flush();
			expect(q.pendingCells().map((p) => p.cell.documentId)).toEqual([]);
			expect(q.runningCells().map((r) => r.cell.documentId)).toEqual(['d3']);
			expect(q.cancelWhere(() => false)).toBe(0);
			q.cancelWhere(() => true);
			await q.idle();
		});
	});
});

describe('GradingQueue pause / persistence hooks / shutdown', () => {
	it('starts nothing while paused, reports the paused blocker and resumes on kick()', async () => {
		let paused = true;
		const events: string[] = [];
		const q = new GradingQueue({
			globalConcurrency: () => 2,
			providerOf: () => 'p',
			providerConcurrency: () => 2,
			isPaused: () => paused,
			onStarted: (c) => events.push(`start ${c.documentId}`),
			onSettled: (c, outcome, requeued) =>
				events.push(`settle ${c.documentId} ${outcome} ${requeued}`),
			run: () => Promise.resolve('done')
		});
		q.restore([
			{ cell: cell('j', 0), enqueuedAt: 't0' },
			{ cell: cell('j', 1), enqueuedAt: 't1' }
		]);
		await new Promise((r) => setTimeout(r, 5));
		expect(events).toEqual([]);
		expect(q.pendingCells().map((p) => [p.enqueuedAt, p.blocker])).toEqual([
			['t0', { kind: 'paused' }],
			['t1', { kind: 'paused' }]
		]);
		paused = false;
		q.kick();
		await q.idle();
		expect(events).toEqual([
			'start d0',
			'start d1',
			'settle d0 done false',
			'settle d1 done false'
		]);
	});

	it('shutdown() aborts running cells as interrupted and starts nothing more', async () => {
		const outcomes: CellOutcome[] = [];
		const q = new GradingQueue({
			globalConcurrency: () => 1,
			providerOf: () => 'p',
			providerConcurrency: () => 1,
			onSettled: (_c, o) => outcomes.push(o),
			run: (_c, signal) =>
				new Promise((_r, reject) => signal.addEventListener('abort', () => reject(new Error('x'))))
		});
		q.enqueue([cell('j', 0), cell('j', 1)]);
		await new Promise((r) => setTimeout(r, 0));
		expect(q.shutdown()).toBe(1);
		await q.settled();
		expect(outcomes).toEqual(['interrupted']);
		expect(q.counts()).toEqual({ queued: 1, running: 0 });
	});

	it('runs cells of one chain one after another, other chains in parallel', async () => {
		const c = (doc: number, criterionId: string): Cell => ({
			rubricId: 'r1',
			documentId: `d${doc}`,
			criterionId,
			judgeId: 'j'
		});
		const gates = new Map<string, ReturnType<typeof deferred>>();
		const started: string[] = [];
		const q = new GradingQueue({
			globalConcurrency: () => 8,
			providerOf: () => 'p',
			providerConcurrency: () => 8,
			chainKey: (x) => `${x.documentId}|${x.judgeId}`,
			run: (x) => {
				const id = `${x.documentId}/${x.criterionId}`;
				started.push(id);
				const g = deferred();
				gates.set(id, g);
				return g.promise;
			}
		});
		q.enqueue([c(0, 'c1'), c(0, 'c2'), c(0, 'c3'), c(1, 'c1'), c(1, 'c2')]);
		await new Promise((r) => setTimeout(r, 0));
		expect(started).toEqual(['d0/c1', 'd1/c1']); // one per submission, both submissions at once
		const waiting = q.pendingCells();
		expect(waiting.map((p) => p.blocker?.kind)).toEqual(['chain', 'chain', 'chain']);
		gates.get('d0/c1')!.resolve('done');
		await new Promise((r) => setTimeout(r, 0));
		expect(started).toEqual(['d0/c1', 'd1/c1', 'd0/c2']); // the next of that chain, right after
		for (const id of ['d1/c1', 'd0/c2']) gates.get(id)!.resolve('done');
		await new Promise((r) => setTimeout(r, 0));
		for (const id of ['d0/c3', 'd1/c2']) gates.get(id)!.resolve('done');
		await q.idle();
		expect(started).toHaveLength(5);
	});

	it('fills 8 slots with 8 submissions, each running its criteria in order before the next starts', async () => {
		const DOCS = 15;
		const CRITS = 5;
		const running = new Set<number>(); // documents with a request in flight
		const finished = new Map<number, number>(); // criteria done per document
		let maxRunning = 0;
		const problems: string[] = [];
		const q = new GradingQueue({
			globalConcurrency: () => 8,
			providerOf: () => 'p',
			providerConcurrency: () => 8,
			chainKey: (x) => `${x.documentId}|${x.judgeId}`,
			run: async (x) => {
				const d = Number(x.documentId.slice(1));
				const k = Number(x.criterionId.slice(1));
				if (running.has(d)) problems.push(`d${d} ran two criteria at once`);
				if ((finished.get(d) ?? 0) !== k) problems.push(`d${d}/c${k} out of order`);
				if (k === 0) {
					// A new submission starts only once an earlier one has finished all its criteria.
					const complete = [...finished.values()].filter((n) => n === CRITS).length;
					if (d >= 8 && complete < d - 7) problems.push(`d${d} started before a slot was free`);
				}
				running.add(d);
				maxRunning = Math.max(maxRunning, running.size);
				await new Promise((r) => setTimeout(r, Math.random() * 3));
				running.delete(d);
				finished.set(d, k + 1);
				return 'done';
			}
		});
		const cells: Cell[] = [];
		for (let d = 0; d < DOCS; d++)
			for (let k = 0; k < CRITS; k++)
				cells.push({ rubricId: 'r1', documentId: `d${d}`, criterionId: `c${k}`, judgeId: 'j' });
		q.enqueue(cells);
		await q.idle();
		expect(problems).toEqual([]);
		expect(maxRunning).toBe(8);
		expect([...finished.values()].every((n) => n === CRITS)).toBe(true);
		expect(finished.size).toBe(DOCS);
	});

	describe('batches', () => {
		const crit = (judgeId: string, doc: number, criterionId: string): Cell => ({
			rubricId: 'r1',
			documentId: `d${doc}`,
			criterionId,
			judgeId
		});
		/** Judge 'b' batches per document; other judges never do. */
		const batchKey = (c: Cell) => (c.judgeId === 'b' ? `${c.documentId}|${c.judgeId}` : null);

		it('runs a judge’s cells of one document together in one slot; others alone', async () => {
			const runs: string[] = [];
			const q = new GradingQueue({
				globalConcurrency: () => 1,
				providerOf: () => 'p',
				providerConcurrency: () => 1,
				batchKey,
				run: (c) => {
					runs.push(`run ${c.documentId}/${c.criterionId}/${c.judgeId}`);
					return Promise.resolve('done');
				},
				runBatch: (items) => {
					runs.push(
						`batch ${items.map((i) => `${i.cell.documentId}/${i.cell.criterionId}`).join(' ')}`
					);
					return Promise.resolve(items.map((): CellOutcome => 'done'));
				}
			});
			q.enqueue([
				crit('b', 0, 'c1'),
				crit('a', 0, 'c1'),
				crit('b', 1, 'c1'),
				crit('b', 0, 'c2'),
				crit('b', 1, 'c2'),
				crit('b', 2, 'c1')
			]);
			await q.idle();
			expect(runs).toEqual([
				'batch d0/c1 d0/c2',
				'run d0/c1/a',
				'batch d1/c1 d1/c2',
				'run d2/c1/b' // alone in its batch: an ordinary single-cell run
			]);
			expect(q.status('r1')).toMatchObject({ done: 6, failed: 0 });
		});

		it('cancels one cell of a running batch without aborting the request', async () => {
			let batchSignal: AbortSignal | undefined;
			let itemSignals: AbortSignal[] = [];
			const outcomes: string[] = [];
			let finish!: () => void;
			const q = new GradingQueue({
				globalConcurrency: () => 1,
				providerOf: () => 'p',
				providerConcurrency: () => 1,
				batchKey,
				onSettled: (c, o) => outcomes.push(`${c.criterionId} ${o}`),
				run: () => Promise.resolve('done'),
				runBatch: (items, signal) => {
					batchSignal = signal;
					itemSignals = items.map((i) => i.signal);
					return new Promise((resolve) => {
						finish = () =>
							resolve(items.map((i): CellOutcome => (i.signal.aborted ? 'cancelled' : 'done')));
					});
				}
			});
			q.enqueue([crit('b', 0, 'c1'), crit('b', 0, 'c2')]);
			await new Promise((r) => setTimeout(r, 0));
			expect(q.counts()).toEqual({ queued: 0, running: 1 }); // one request for both cells
			expect(new Set(q.runningCells().map((r) => r.runId)).size).toBe(1);
			q.cancelWhere((c) => c.criterionId === 'c1');
			expect(itemSignals.map((s) => s.aborted)).toEqual([true, false]);
			expect(batchSignal?.aborted).toBe(false);
			finish();
			await q.idle();
			expect(outcomes).toEqual(['c1 cancelled', 'c2 done']);
		});

		it('aborts the request once every cell of the batch is cancelled', async () => {
			let batchSignal: AbortSignal | undefined;
			const q = new GradingQueue({
				globalConcurrency: () => 1,
				providerOf: () => 'p',
				providerConcurrency: () => 1,
				batchKey,
				run: () => Promise.resolve('done'),
				runBatch: (_items, signal) => {
					batchSignal = signal;
					return new Promise((_r, reject) =>
						signal.addEventListener('abort', () => reject(new Error('aborted')))
					);
				}
			});
			q.enqueue([crit('b', 0, 'c1'), crit('b', 0, 'c2')]);
			await new Promise((r) => setTimeout(r, 0));
			q.cancel('r1');
			expect(batchSignal?.aborted).toBe(true);
			await q.idle();
			expect(q.counts()).toEqual({ queued: 0, running: 0 });
		});
	});
});
