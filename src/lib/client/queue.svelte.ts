// Live pending-work queue (Activity → Pending, the navbar count). One shared store: it listens to
// `queue-changed` on /api/activity/events, refetches GET /api/queue (debounced) and, as a fallback
// for missed events, polls every 5 s while anything is pending. Reference-counted: `acquire()`
// starts it, the returned function releases it; it stops when nobody uses it.

import { toasts } from '@ruckc/truss-ui';
import { api, errorMessage } from './api';
import { ActivityStream } from './activity.svelte';
import { isolate } from './bidi';
import type { QueueCounts, QueueItem, SubmissionFit } from '#lib/types';

const DEBOUNCE_MS = 300;
const POLL_MS = 5000;

class QueueStore {
	items = $state<QueueItem[]>([]);
	counts = $state<QueueCounts>({ queued: 0, running: 0, paused: false });
	loaded = $state(false);
	error = $state<string | null>(null);
	/** False when GET /api/queue isn't available (404): the UI hides itself. */
	available = $state(true);

	readonly total = $derived(this.counts.queued + this.counts.running);
	/** No new work starts while paused (running items finish). Persisted server-side. */
	readonly paused = $derived(!!this.counts.paused);
	/** A pause/resume request is in flight. */
	toggling = $state(false);

	#users = 0;
	#stream = new ActivityStream(
		(e) => {
			if (e.type !== 'queue-changed') return;
			this.counts = { ...e.counts, paused: e.counts.paused ?? this.counts.paused };
			this.schedule();
		},
		() => this.schedule(0)
	);
	#timer: ReturnType<typeof setTimeout> | null = null;
	#poll: ReturnType<typeof setTimeout> | null = null;
	#gen = 0;

	get connected() {
		return this.#stream.connected;
	}

	acquire(): () => void {
		if (this.#users++ === 0) {
			this.#stream.start();
			this.schedule(0);
		}
		let released = false;
		return () => {
			if (released) return;
			released = true;
			if (--this.#users === 0) this.#stop();
		};
	}

	/** Refetch soon (coalesces bursts of events). */
	schedule(delay = DEBOUNCE_MS) {
		if (this.#users === 0) return;
		if (this.#timer) clearTimeout(this.#timer);
		this.#timer = setTimeout(() => {
			this.#timer = null;
			void this.refresh();
		}, delay);
	}

	async refresh() {
		const gen = ++this.#gen;
		try {
			const r = await api.queue();
			if (gen !== this.#gen) return;
			this.items = r.items;
			this.counts = r.counts;
			this.error = null;
			this.available = true;
		} catch (e) {
			if (gen !== this.#gen) return;
			if ((e as { status?: number }).status === 404) this.available = false;
			this.error = errorMessage(e);
		} finally {
			if (gen === this.#gen) {
				this.loaded = true;
				this.#schedulePoll();
			}
		}
	}

	/**
	 * Toast for freshly queued work: `Queued 3 cells`, or while paused a warning
	 * `Queued 3 cells (paused — will start when resumed)`.
	 */
	toastQueued(text: string) {
		if (this.paused) toasts.warning(`${text} (paused — will start when resumed)`);
		else toasts.success(text);
	}

	/**
	 * Queues grading of one submission (only missing/outdated cells with `onlyStale`) and toasts the
	 * outcome. Throws on failure (callers toast the error).
	 */
	async gradeSubmission(rubricId: string, d: { id: string; filename: string }, onlyStale: boolean) {
		const r = await api.grade(rubricId, { documentIds: [d.id], onlyStale });
		if (r.queued)
			this.toastQueued(
				`Queued ${r.queued} ${r.queued === 1 ? 'cell' : 'cells'} for ${isolate(d.filename)}`
			);
		else if (!r.tooLarge.length) toasts.success('Nothing to grade — all cells are up to date');
		this.warnTooLarge(r.tooLarge);
		return r.queued;
	}

	/** Grading held back submissions over some judges' document budget (never cut): say so. */
	warnTooLarge(list: SubmissionFit[]) {
		if (!list.length) return;
		const judges = [...new Set(list.flatMap((s) => s.tooLargeFor.map((t) => t.label)))];
		toasts.warning(
			`${list.length === 1 ? `${isolate(list[0].filename)} is` : `${list.length} submissions are`} too large for ${judges.join(', ')} and ${list.length === 1 ? 'was' : 'were'} not queued for ${judges.length === 1 ? 'that judge' : 'those judges'}. Review them on the Submissions tab (leave out annexes or raise Max document size).`,
			12000
		);
	}

	/** Drop items locally right away (after a cancel), before the refetch lands. */
	remove(keys: Iterable<string>) {
		const gone = new Set(keys);
		this.items = this.items.filter((i) => !gone.has(i.key));
		this.counts = {
			queued: this.items.filter((i) => i.status === 'queued').length,
			running: this.items.filter((i) => i.status === 'running').length,
			paused: this.counts.paused
		};
	}

	/** Pause (no new work starts; running work finishes) or resume the queue. Toasts the outcome. */
	async setPaused(paused: boolean): Promise<boolean> {
		if (this.toggling) return false;
		this.toggling = true;
		try {
			const r = paused ? await api.pauseQueue() : await api.resumeQueue();
			this.counts = r.counts;
			if (paused)
				toasts.warning(
					r.counts.running
						? `Work queue paused — ${r.counts.running} running will finish, nothing new will start`
						: 'Work queue paused — nothing new will start'
				);
			else
				toasts.success(
					r.counts.queued
						? `Work queue resumed — ${r.counts.queued} waiting will start`
						: 'Work queue resumed'
				);
			return true;
		} catch (e) {
			toasts.danger(`Could not ${paused ? 'pause' : 'resume'} the work queue: ${errorMessage(e)}`);
			return false;
		} finally {
			this.toggling = false;
			this.schedule(0);
		}
	}

	#schedulePoll() {
		if (this.#poll) clearTimeout(this.#poll);
		this.#poll = null;
		if (this.#users === 0 || this.items.length === 0) return;
		this.#poll = setTimeout(() => {
			this.#poll = null;
			void this.refresh();
		}, POLL_MS);
	}

	#stop() {
		this.#stream.stop();
		if (this.#timer) clearTimeout(this.#timer);
		if (this.#poll) clearTimeout(this.#poll);
		this.#timer = this.#poll = null;
		this.#gen++;
	}
}

export const queue = new QueueStore();
