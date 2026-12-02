// In-process grading queue: global + per-provider concurrency, dedupe, cancel, live status.
import { ProviderSlots } from './slots';

export interface Cell {
	rubricId: string;
	documentId: string;
	criterionId: string;
	judgeId: string;
}

export type CellOutcome = 'done' | 'failed' | 'cancelled';

export interface QueueStatus {
	queued: number;
	running: number;
	done: number;
	failed: number;
}

export interface QueueDeps {
	/** Grade one cell. Should resolve with its outcome; a rejection counts as 'failed'. */
	run(cell: Cell, signal: AbortSignal): Promise<CellOutcome>;
	globalConcurrency(): number;
	/** Provider id of a judge (judges sharing a provider share its slots). undefined → the judge id. */
	providerOf(judgeId: string): string | undefined;
	/** Max parallel calls to a provider (ProviderConfig.maxConcurrency). */
	providerConcurrency(providerId: string): number;
	/** Shared slot pool (also used by compile/chat calls). Defaults to a private pool. */
	slots?: ProviderSlots;
	/** Called whenever a rubric's counts change. */
	onStatus?(rubricId: string, status: QueueStatus): void;
	/** Called for pending cells dropped by cancel(). */
	onDropped?(cell: Cell): void;
}

export const cellKey = (c: Cell) => `${c.documentId}|${c.criterionId}|${c.judgeId}`;

interface Running {
	cell: Cell;
	controller: AbortController;
	providerId: string;
}

export class GradingQueue {
	private pending: Cell[] = [];
	private pendingKeys = new Set<string>();
	private running = new Map<string, Running>();
	private stats = new Map<string, { done: number; failed: number }>();
	private waiters: (() => void)[] = [];
	private pumpScheduled = false;

	private slots: ProviderSlots;

	constructor(private deps: QueueDeps) {
		this.slots = deps.slots ?? new ProviderSlots();
		// A slot freed by a compile/chat call (or anything else) may unblock pending cells.
		this.slots.onRelease(() => {
			if (this.pending.length) this.schedulePump();
		});
	}

	/** Adds cells not already pending; returns the accepted ones. Work starts on the next microtask. */
	enqueue(cells: Cell[]): Cell[] {
		const accepted: Cell[] = [];
		const touched = new Set<string>();
		for (const c of cells) {
			const key = cellKey(c);
			if (this.pendingKeys.has(key)) continue;
			if (!this.isActive(c.rubricId) && !touched.has(c.rubricId)) {
				this.stats.set(c.rubricId, { done: 0, failed: 0 }); // new batch → reset counters
			}
			touched.add(c.rubricId);
			this.pendingKeys.add(key);
			this.pending.push(c);
			accepted.push(c);
		}
		for (const r of touched) this.emit(r);
		if (accepted.length) this.schedulePump();
		return accepted;
	}

	/** Drop pending cells of a rubric and abort its running ones. */
	cancel(rubricId: string): void {
		const dropped = this.pending.filter((c) => c.rubricId === rubricId);
		this.pending = this.pending.filter((c) => c.rubricId !== rubricId);
		for (const c of dropped) {
			this.pendingKeys.delete(cellKey(c));
			this.deps.onDropped?.(c);
		}
		for (const r of this.running.values()) if (r.cell.rubricId === rubricId) r.controller.abort();
		this.emit(rubricId);
		this.checkIdle();
	}

	status(rubricId: string): QueueStatus {
		const s = this.stats.get(rubricId) ?? { done: 0, failed: 0 };
		let queued = 0;
		let running = 0;
		for (const c of this.pending) if (c.rubricId === rubricId) queued++;
		for (const r of this.running.values()) if (r.cell.rubricId === rubricId) running++;
		return { queued, running, done: s.done, failed: s.failed };
	}

	isPending(c: Cell): boolean {
		return this.pendingKeys.has(cellKey(c));
	}

	isRunning(c: Cell): boolean {
		return this.running.has(cellKey(c));
	}

	/** Resolves when nothing is pending or running. */
	idle(): Promise<void> {
		if (!this.pending.length && !this.running.size) return Promise.resolve();
		return new Promise((r) => this.waiters.push(r));
	}

	private isActive(rubricId: string): boolean {
		return (
			this.pending.some((c) => c.rubricId === rubricId) ||
			[...this.running.values()].some((r) => r.cell.rubricId === rubricId)
		);
	}

	private emit(rubricId: string) {
		try {
			this.deps.onStatus?.(rubricId, this.status(rubricId));
		} catch (err) {
			console.error('[queue] onStatus failed', err);
		}
	}

	private schedulePump() {
		if (this.pumpScheduled) return;
		this.pumpScheduled = true;
		queueMicrotask(() => {
			this.pumpScheduled = false;
			this.pump();
		});
	}

	private pump() {
		const globalMax = Math.max(1, Math.floor(this.deps.globalConcurrency() || 1));
		const providerOf = new Map<string, string>();
		const providerMax = new Map<string, number>();
		const pidOf = (j: string) => {
			if (!providerOf.has(j)) providerOf.set(j, this.deps.providerOf(j) ?? `judge:${j}`);
			return providerOf.get(j)!;
		};
		const limitFor = (p: string) => {
			if (!providerMax.has(p))
				providerMax.set(p, Math.max(1, Math.floor(this.deps.providerConcurrency(p) || 1)));
			return providerMax.get(p)!;
		};
		for (let i = 0; i < this.pending.length && this.running.size < globalMax;) {
			const c = this.pending[i];
			const key = cellKey(c);
			const pid = pidOf(c.judgeId);
			if (this.running.has(key) || !this.slots.tryAcquire(pid, limitFor(pid))) {
				i++;
				continue;
			}
			this.pending.splice(i, 1);
			this.pendingKeys.delete(key);
			this.start(c, key, pid);
		}
		this.checkIdle();
	}

	private start(cell: Cell, key: string, providerId: string) {
		const controller = new AbortController();
		this.running.set(key, { cell, controller, providerId });
		this.emit(cell.rubricId);
		let p: Promise<CellOutcome>;
		try {
			p = this.deps.run(cell, controller.signal);
		} catch (err) {
			p = Promise.reject(err instanceof Error ? err : new Error(String(err)));
		}
		void p
			.catch((err): CellOutcome => {
				if (!controller.signal.aborted) console.error('[queue] cell failed', err);
				return controller.signal.aborted ? 'cancelled' : 'failed';
			})
			.then((outcome) => {
				this.running.delete(key);
				this.slots.release(providerId); // notifies onRelease → schedulePump
				const s = this.stats.get(cell.rubricId) ?? { done: 0, failed: 0 };
				if (outcome === 'done') s.done++;
				else if (outcome === 'failed') s.failed++;
				this.stats.set(cell.rubricId, s);
				this.emit(cell.rubricId);
				this.pump();
			});
	}

	private checkIdle() {
		if (this.pending.length || this.running.size) return;
		const w = this.waiters;
		this.waiters = [];
		for (const r of w) r();
	}
}
