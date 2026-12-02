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
});
