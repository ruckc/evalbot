// Grading scheduler: global + per-provider concurrency, dedupe, cancel, pause, live status. Persistence
// (queue_items) is done by the deps (`onStarted` / `onSettled` / `onDropped`, see grading.ts); the queue
// itself only keeps the in-memory mirror and decides what starts when.
import { ProviderSlots } from './slots';

export interface Cell {
	rubricId: string;
	documentId: string;
	criterionId: string;
	judgeId: string;
}

/** 'interrupted': aborted because the server is shutting down (the item stays queued for recovery). */
export type CellOutcome = 'done' | 'failed' | 'cancelled' | 'interrupted';

/** Abort reason used when the server shuts down: work is left queued, not recorded as cancelled/failed. */
export class QueueShutdown extends Error {
	constructor() {
		super('Server shutting down');
		this.name = 'QueueShutdown';
	}
}

export const isShutdownAbort = (signal: AbortSignal) =>
	signal.aborted && signal.reason instanceof QueueShutdown;

export interface QueueStatus {
	queued: number;
	running: number;
	done: number;
	failed: number;
}

export interface QueueDeps {
	/**
	 * Grade one cell. Should resolve with its outcome; a rejection counts as 'failed'. `onRequest` is
	 * called with the llm_requests row id when the cell's LLM request starts (see `runningCells`).
	 */
	run(
		cell: Cell,
		signal: AbortSignal,
		onRequest: (requestId: string) => void
	): Promise<CellOutcome>;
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
	/** Called whenever cells are added, started, finished or cancelled (any rubric). */
	onChange?(): void;
	/** While true, nothing new starts (running cells finish normally). */
	isPaused?(): boolean;
	/** A cell is about to run (before `run`). */
	onStarted?(cell: Cell): void;
	/**
	 * A run settled (after `run` resolved/rejected, before the next pump). `requeued`: the same cell is
	 * pending again (it was queued while running) and will run once more.
	 */
	onSettled?(cell: Cell, outcome: CellOutcome, requeued: boolean): void;
	/**
	 * Pending cells with the same non-null key start together as one batch: one `runBatch` call taking
	 * one global and one provider slot. null (or no `runBatch`): the cell runs alone through `run`.
	 */
	batchKey?(cell: Cell): string | null;
	/**
	 * Cells with the same non-null key never run at the same time: the next starts once the previous
	 * finished (sequential requests let a server reuse its cache of the shared prompt prefix).
	 */
	chainKey?(cell: Cell): string | null;
	/**
	 * Runs a batch of 2+ cells; resolves with each cell's outcome, in order (a rejection: each cell
	 * 'failed', or 'cancelled' / 'interrupted' by its own signal). An item's `signal` aborts when that cell
	 * is cancelled; `signal` aborts when every cell of the batch is, or on shutdown (QueueShutdown).
	 */
	runBatch?(
		items: { cell: Cell; signal: AbortSignal }[],
		signal: AbortSignal,
		onRequest: (requestId: string) => void
	): Promise<CellOutcome[]>;
}

/** What keeps a pending cell from starting right now (null: it starts on the next pump). */
export type QueueBlocker =
	/** The queue is paused. */
	| { kind: 'paused' }
	| { kind: 'global'; used: number; limit: number }
	/** The same cell is still running (it was re-queued meanwhile). */
	| { kind: 'same-cell' }
	/** Another cell of its chain (same submission and judge) is running: they run one after another. */
	| { kind: 'chain' }
	| { kind: 'provider'; providerId: string; used: number; limit: number; waiting: number };

export interface PendingCell {
	cell: Cell;
	key: string;
	enqueuedAt: string;
	providerId: string;
	blocker: QueueBlocker | null;
}

export interface RunningCell {
	cell: Cell;
	key: string;
	enqueuedAt: string;
	startedAt: string;
	providerId: string;
	requestId: string | null;
	/** Cells with the same runId run together in one request (a batch). */
	runId: number;
}

export const cellKey = (c: Cell) => `${c.documentId}|${c.criterionId}|${c.judgeId}`;

interface Running {
	cell: Cell;
	controller: AbortController;
	providerId: string;
	enqueuedAt: string;
	startedAt: string;
	requestId: string | null;
	runId: number;
	/** Its chain key (claimed in busyChains while it runs), or null. */
	chain: string | null;
}

export class GradingQueue {
	private pending: Cell[] = [];
	private pendingKeys = new Set<string>();
	private enqueuedAt = new Map<string, string>();
	private running = new Map<string, Running>();
	/** Runs in flight: a batch of cells counts once (global concurrency is per run, not per cell). */
	private activeRuns = 0;
	private nextRunId = 0;
	/** Chain keys of running cells (with how many cells hold each). */
	private busyChains = new Map<string, number>();
	private stats = new Map<string, { done: number; failed: number }>();
	private waiters: (() => void)[] = [];
	private pumpScheduled = false;
	/** Set by shutdown(): nothing starts any more. */
	private stopped = false;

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
			this.enqueuedAt.set(key, new Date().toISOString());
			this.pending.push(c);
			accepted.push(c);
		}
		for (const r of touched) this.emit(r);
		if (accepted.length) {
			this.changed();
			this.schedulePump();
		}
		return accepted;
	}

	/**
	 * Load persisted pending cells (startup recovery), in order, behind anything already pending. No
	 * callbacks besides status/change events; work starts on the next microtask unless paused.
	 */
	restore(items: { cell: Cell; enqueuedAt: string }[]): number {
		let n = 0;
		const touched = new Set<string>();
		for (const { cell: c, enqueuedAt } of items) {
			const key = cellKey(c);
			if (this.pendingKeys.has(key)) continue;
			this.pendingKeys.add(key);
			this.enqueuedAt.set(key, enqueuedAt);
			this.pending.push(c);
			touched.add(c.rubricId);
			n++;
		}
		for (const r of touched) this.emit(r);
		if (n) {
			this.changed();
			this.schedulePump();
		}
		return n;
	}

	/** Re-check what can start (e.g. after resume). */
	kick(): void {
		this.changed();
		this.schedulePump();
	}

	/**
	 * Server shutdown: start nothing more and abort running cells with a QueueShutdown reason (their run
	 * resolves 'interrupted' and their items stay persisted). Returns how many were aborted.
	 */
	shutdown(): number {
		this.stopped = true;
		let n = 0;
		for (const r of this.running.values()) {
			if (r.controller.signal.aborted) continue;
			r.controller.abort(new QueueShutdown());
			n++;
		}
		return n;
	}

	/** Drop pending cells of a rubric and abort its running ones. */
	cancel(rubricId: string): number {
		const n = this.cancelWhere((c) => c.rubricId === rubricId);
		this.emit(rubricId); // always report, even when nothing matched
		return n;
	}

	/**
	 * Drop pending cells matching `pred` (onDropped is called for each) and abort matching running ones
	 * (their run() sees the signal and resolves 'cancelled'). Returns how many cells were affected.
	 */
	cancelWhere(pred: (c: Cell) => boolean): number {
		const dropped = this.pending.filter(pred);
		const touched = new Set<string>();
		if (dropped.length) {
			const drop = new Set(dropped);
			this.pending = this.pending.filter((c) => !drop.has(c));
		}
		for (const c of dropped) {
			const key = cellKey(c);
			this.pendingKeys.delete(key);
			if (!this.running.has(key)) this.enqueuedAt.delete(key);
			touched.add(c.rubricId);
			try {
				this.deps.onDropped?.(c);
			} catch (err) {
				console.error('[queue] onDropped failed', err);
			}
		}
		let aborted = 0;
		for (const r of this.running.values()) {
			if (r.controller.signal.aborted || !pred(r.cell)) continue;
			r.controller.abort();
			aborted++;
		}
		for (const r of touched) this.emit(r);
		if (dropped.length) this.changed();
		this.checkIdle();
		return dropped.length + aborted;
	}

	/**
	 * Pending cells in execution order, each with what currently keeps it from starting. Simulates the
	 * pump: earlier cells that could start take their global/provider capacity first.
	 */
	pendingCells(): PendingCell[] {
		const globalMax = this.globalMax();
		let globalUsed = this.activeRuns;
		const used = new Map<string, number>();
		const limits = new Map<string, number>();
		const out: PendingCell[] = [];
		const paused = this.isPaused();
		const chains = new Set(this.busyChains.keys());
		for (const c of this.pending) {
			const key = cellKey(c);
			const pid = this.deps.providerOf(c.judgeId) ?? `judge:${c.judgeId}`;
			if (!limits.has(pid)) limits.set(pid, this.providerMax(pid));
			if (!used.has(pid)) used.set(pid, this.slots.used(pid));
			const limit = limits.get(pid)!;
			const waiting = this.slots.waiting(pid);
			const chain = this.chainKeyOf(c);
			let blocker: QueueBlocker | null = null;
			if (paused) blocker = { kind: 'paused' };
			else if (globalUsed >= globalMax)
				blocker = { kind: 'global', used: globalUsed, limit: globalMax };
			else if (this.running.has(key)) blocker = { kind: 'same-cell' };
			else if (chain !== null && chains.has(chain)) blocker = { kind: 'chain' };
			else if (used.get(pid)! >= limit || waiting > 0)
				blocker = { kind: 'provider', providerId: pid, used: used.get(pid)!, limit, waiting };
			else {
				globalUsed++;
				used.set(pid, used.get(pid)! + 1);
				if (chain !== null) chains.add(chain);
			}
			out.push({
				cell: c,
				key,
				enqueuedAt: this.enqueuedAt.get(key) ?? '',
				providerId: pid,
				blocker
			});
		}
		return out;
	}

	/** Running cells in start order, with the id of their current LLM request (if one started). */
	runningCells(): RunningCell[] {
		return [...this.running.entries()].map(([key, r]) => ({
			cell: r.cell,
			key,
			enqueuedAt: r.enqueuedAt,
			startedAt: r.startedAt,
			providerId: r.providerId,
			requestId: r.requestId,
			runId: r.runId
		}));
	}

	/** Pending cells and running requests (a batch of cells counts once) across all rubrics. */
	counts(): { queued: number; running: number } {
		return { queued: this.pending.length, running: this.activeRuns };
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

	/** Resolves when nothing is running (pending cells may remain, e.g. while paused). */
	async settled(): Promise<void> {
		while (this.running.size) {
			await new Promise<void>((r) => this.settleWaiters.push(r));
		}
	}

	private settleWaiters: (() => void)[] = [];

	private isPaused(): boolean {
		if (this.stopped) return true;
		try {
			return Boolean(this.deps.isPaused?.());
		} catch (err) {
			console.error('[queue] isPaused failed', err);
			return false;
		}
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

	private changed() {
		try {
			this.deps.onChange?.();
		} catch (err) {
			console.error('[queue] onChange failed', err);
		}
	}

	private globalMax(): number {
		return Math.max(1, Math.floor(this.deps.globalConcurrency() || 1));
	}

	private providerMax(pid: string): number {
		return Math.max(1, Math.floor(this.deps.providerConcurrency(pid) || 1));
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
		if (this.isPaused()) {
			this.checkIdle();
			return;
		}
		const globalMax = this.globalMax();
		const providerOf = new Map<string, string>();
		const providerMax = new Map<string, number>();
		const pidOf = (j: string) => {
			if (!providerOf.has(j)) providerOf.set(j, this.deps.providerOf(j) ?? `judge:${j}`);
			return providerOf.get(j)!;
		};
		const limitFor = (p: string) => {
			if (!providerMax.has(p)) providerMax.set(p, this.providerMax(p));
			return providerMax.get(p)!;
		};
		const batchKeys = new Map<string, string | null>();
		const batchKeyOf = (c: Cell, key: string) => {
			if (!batchKeys.has(key)) batchKeys.set(key, this.batchKeyOf(c));
			return batchKeys.get(key)!;
		};
		const chainKeys = new Map<string, string | null>();
		const chainBusy = (c: Cell, key: string) => {
			if (!chainKeys.has(key)) chainKeys.set(key, this.chainKeyOf(c));
			const ck = chainKeys.get(key)!;
			return ck !== null && this.busyChains.has(ck);
		};
		for (let i = 0; i < this.pending.length && this.activeRuns < globalMax;) {
			const c = this.pending[i];
			const key = cellKey(c);
			const pid = pidOf(c.judgeId);
			if (
				this.running.has(key) ||
				chainBusy(c, key) ||
				!this.slots.tryAcquire(pid, limitFor(pid))
			) {
				i++;
				continue;
			}
			this.pending.splice(i, 1);
			this.pendingKeys.delete(key);
			const batch = [{ cell: c, key }];
			const bk = batchKeyOf(c, key);
			if (bk !== null) {
				// Its batch mates ride along (same slot), wherever they are in the pending list.
				for (let k = 0; k < this.pending.length;) {
					const o = this.pending[k];
					const ok = cellKey(o);
					if (this.running.has(ok) || batchKeyOf(o, ok) !== bk) {
						k++;
						continue;
					}
					this.pending.splice(k, 1);
					this.pendingKeys.delete(ok);
					batch.push({ cell: o, key: ok });
					if (k < i) i--;
				}
			}
			this.start(batch, pid);
		}
		this.checkIdle();
	}

	private chainKeyOf(c: Cell): string | null {
		if (!this.deps.chainKey) return null;
		try {
			return this.deps.chainKey(c) ?? null;
		} catch (err) {
			console.error('[queue] chainKey failed', err);
			return null;
		}
	}

	private batchKeyOf(c: Cell): string | null {
		if (!this.deps.batchKey || !this.deps.runBatch) return null;
		try {
			return this.deps.batchKey(c) ?? null;
		} catch (err) {
			console.error('[queue] batchKey failed', err);
			return null;
		}
	}

	/** Starts one run: a single cell through `run`, or a batch of cells through `runBatch`. */
	private start(batch: { cell: Cell; key: string }[], providerId: string) {
		const startedAt = new Date().toISOString();
		const runId = ++this.nextRunId;
		const runController = new AbortController();
		const entries = batch.map(({ cell, key }) => {
			const entry: Running = {
				cell,
				// Alone, the cell's controller is the run's; in a batch each cell is cancelled on its own.
				controller: batch.length === 1 ? runController : new AbortController(),
				providerId,
				enqueuedAt: this.enqueuedAt.get(key) ?? startedAt,
				startedAt,
				requestId: null,
				runId,
				chain: this.chainKeyOf(cell)
			};
			this.running.set(key, entry);
			if (entry.chain !== null)
				this.busyChains.set(entry.chain, (this.busyChains.get(entry.chain) ?? 0) + 1);
			return { key, entry };
		});
		this.activeRuns++;
		if (batch.length > 1) {
			for (const { entry } of entries) {
				entry.controller.signal.addEventListener(
					'abort',
					() => {
						const reason: unknown = entry.controller.signal.reason;
						if (reason instanceof QueueShutdown) runController.abort(reason);
						else if (entries.every((e) => e.entry.controller.signal.aborted)) runController.abort();
					},
					{ once: true }
				);
			}
		}
		for (const { entry } of entries) {
			try {
				this.deps.onStarted?.(entry.cell);
			} catch (err) {
				console.error('[queue] onStarted failed', err);
			}
		}
		const rubrics = new Set(batch.map((b) => b.cell.rubricId));
		for (const r of rubrics) this.emit(r);
		this.changed();
		const onRequest = (id: string) => {
			for (const { entry } of entries) entry.requestId = id;
			this.changed();
		};
		let p: Promise<CellOutcome[]>;
		try {
			p =
				batch.length === 1
					? this.deps.run(batch[0].cell, runController.signal, onRequest).then((o) => [o])
					: this.deps.runBatch!(
							entries.map(({ entry }) => ({ cell: entry.cell, signal: entry.controller.signal })),
							runController.signal,
							onRequest
						);
		} catch (err) {
			p = Promise.reject(err instanceof Error ? err : new Error(String(err)));
		}
		const failedOutcome = (signal: AbortSignal): CellOutcome =>
			isShutdownAbort(signal) ? 'interrupted' : signal.aborted ? 'cancelled' : 'failed';
		void p
			.then(
				(outcomes) => entries.map((_, i) => outcomes[i] ?? 'failed'),
				(err: unknown) => {
					if (!runController.signal.aborted) console.error('[queue] cell failed', err);
					return entries.map(({ entry }) => failedOutcome(entry.controller.signal));
				}
			)
			.then((outcomes) => {
				this.activeRuns--;
				entries.forEach(({ key, entry }, i) => {
					const outcome = outcomes[i];
					this.running.delete(key);
					if (entry.chain !== null) {
						const n = (this.busyChains.get(entry.chain) ?? 1) - 1;
						if (n > 0) this.busyChains.set(entry.chain, n);
						else this.busyChains.delete(entry.chain);
					}
					const requeued = this.pendingKeys.has(key);
					if (!requeued) this.enqueuedAt.delete(key);
					try {
						this.deps.onSettled?.(entry.cell, outcome, requeued);
					} catch (err) {
						console.error('[queue] onSettled failed', err);
					}
					const s = this.stats.get(entry.cell.rubricId) ?? { done: 0, failed: 0 };
					if (outcome === 'done') s.done++;
					else if (outcome === 'failed') s.failed++;
					this.stats.set(entry.cell.rubricId, s);
				});
				const sw = this.settleWaiters;
				this.settleWaiters = [];
				for (const r of sw) r();
				this.slots.release(providerId); // notifies onRelease → schedulePump
				for (const r of rubrics) this.emit(r);
				this.changed();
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
