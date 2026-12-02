import { EventEmitter } from 'node:events';
import type { ActivityEvent, LiveEvent } from '#lib/types';

// Singleton on globalThis so dev-server HMR / duplicate module instances share one bus.
const KEY = Symbol.for('evalbot.events');
type G = typeof globalThis & { [KEY]?: EventEmitter };
function bus(): EventEmitter {
	const g = globalThis as G;
	if (!g[KEY]) {
		g[KEY] = new EventEmitter();
		g[KEY].setMaxListeners(0);
	}
	return g[KEY];
}

export function publish(rubricId: string, e: LiveEvent): void {
	try {
		bus().emit(rubricId, e);
	} catch (err) {
		console.error('[events] listener error', err);
	}
}

export function subscribe(rubricId: string, fn: (e: LiveEvent) => void): () => void {
	const b = bus();
	b.on(rubricId, fn);
	return () => {
		b.off(rubricId, fn);
	};
}

// Global (not per-rubric) channel: LLM request log events for the Activity tab.
// A Symbol event name cannot collide with a rubric id.
const GLOBAL = Symbol.for('evalbot.events.global');

export function publishGlobal(e: ActivityEvent): void {
	try {
		bus().emit(GLOBAL, e);
	} catch (err) {
		console.error('[events] listener error', err);
	}
}

export function subscribeGlobal(fn: (e: ActivityEvent) => void): () => void {
	const b = bus();
	b.on(GLOBAL, fn);
	return () => {
		b.off(GLOBAL, fn);
	};
}
