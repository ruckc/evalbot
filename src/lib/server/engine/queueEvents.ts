// Global `queue-changed` activity events, coalesced. Sources (grading queue, compile jobs) register a
// counter; any change schedules one event carrying the summed counts at send time.
import type { QueueCounts } from '#lib/types';
import { publishGlobal } from '#lib/server/events';
import { isQueuePaused } from './queueStore';

type SourceCounts = Pick<QueueCounts, 'queued' | 'running'>;

/** At most one `queue-changed` event per window (the first change opens it; counts are read at its end). */
export const QUEUE_EVENT_DELAY_MS = 250;

interface State {
	sources: Map<string, () => SourceCounts>;
	timer: ReturnType<typeof setTimeout> | null;
}

const KEY = Symbol.for('evalbot.queueEvents');
type G = typeof globalThis & { [KEY]?: State };
function state(): State {
	const g = globalThis as G;
	return (g[KEY] ??= { sources: new Map(), timer: null });
}

/** Register (or replace, e.g. after HMR) a named source of pending/running counts. */
export function registerQueueSource(name: string, counts: () => SourceCounts): void {
	state().sources.set(name, counts);
}

/** Pending + running work across every source, and whether the queue is paused. */
export function queueCounts(): QueueCounts {
	let paused = false;
	try {
		paused = isQueuePaused();
	} catch (err) {
		console.error('[queue] pause state unavailable', err);
	}
	const out: QueueCounts = { queued: 0, running: 0, paused };
	for (const fn of state().sources.values()) {
		try {
			const c = fn();
			out.queued += c.queued;
			out.running += c.running;
		} catch (err) {
			console.error('[queue] counts failed', err);
		}
	}
	return out;
}

/** Schedule a `queue-changed` event on the global channel (coalesced over QUEUE_EVENT_DELAY_MS). */
export function notifyQueueChanged(): void {
	const s = state();
	if (s.timer) return;
	s.timer = setTimeout(() => {
		s.timer = null;
		publishGlobal({ type: 'queue-changed', counts: queueCounts() });
	}, QUEUE_EVENT_DELAY_MS);
	s.timer.unref?.();
}
