// Live pending-work queue (Activity → Pending, the navbar count). One shared store: it listens to
// `queue-changed` on /api/activity/events, refetches GET /api/queue (debounced) and, as a fallback
// for missed events, polls every 5 s while anything is pending. Reference-counted: `acquire()`
// starts it, the returned function releases it; it stops when nobody uses it.

import { api, errorMessage } from './api';
import { ActivityStream } from './activity.svelte';
import type { QueueCounts, QueueItem } from '#lib/types';

const DEBOUNCE_MS = 300;
const POLL_MS = 5000;

class QueueStore {
	items = $state<QueueItem[]>([]);
	counts = $state<QueueCounts>({ queued: 0, running: 0 });
	loaded = $state(false);
	error = $state<string | null>(null);
	/** False when GET /api/queue isn't available (404): the UI hides itself. */
	available = $state(true);

	readonly total = $derived(this.counts.queued + this.counts.running);

	#users = 0;
	#stream = new ActivityStream(
		(e) => {
			if (e.type !== 'queue-changed') return;
			this.counts = e.counts;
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

	/** Drop items locally right away (after a cancel), before the refetch lands. */
	remove(keys: Iterable<string>) {
		const gone = new Set(keys);
		this.items = this.items.filter((i) => !gone.has(i.key));
		this.counts = {
			queued: this.items.filter((i) => i.status === 'queued').length,
			running: this.items.filter((i) => i.status === 'running').length
		};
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
