// Live LLM request log: subscribes to the SSE stream at /api/activity/events (insert + update of a
// request, and `queue-changed` when pending work changes) with exponential-backoff reconnect. `onresync` fires after a reconnect so the page can
// refetch whatever it missed while the stream was down.

import { api } from './api';
import type { ActivityEvent } from '#lib/types';

export class ActivityStream {
	connected = $state(false);

	#onevent: (e: ActivityEvent) => void;
	#onresync: () => void;
	#es: EventSource | null = null;
	#stopped = true;
	#retry = 0;
	#retryTimer: ReturnType<typeof setTimeout> | null = null;
	#hadConnection = false;

	constructor(onevent: (e: ActivityEvent) => void, onresync: () => void) {
		this.#onevent = onevent;
		this.#onresync = onresync;
	}

	start() {
		this.#stopped = false;
		this.#connect();
	}

	stop() {
		this.#stopped = true;
		this.#es?.close();
		this.#es = null;
		if (this.#retryTimer) clearTimeout(this.#retryTimer);
		this.#retryTimer = null;
		this.connected = false;
	}

	#connect() {
		if (this.#stopped) return;
		const es = new EventSource(api.activityEventsUrl());
		this.#es = es;
		es.onopen = () => {
			this.connected = true;
			this.#retry = 0;
			if (this.#hadConnection) this.#onresync();
			this.#hadConnection = true;
		};
		es.onmessage = (msg: MessageEvent<string>) => {
			if (!msg.data) return;
			try {
				const e = JSON.parse(msg.data) as ActivityEvent;
				if ((e?.type === 'request' && e.request) || (e?.type === 'queue-changed' && e.counts))
					this.#onevent(e);
			} catch (err) {
				console.warn('bad activity event', err, msg.data);
			}
		};
		es.onerror = () => {
			this.connected = false;
			// The browser retries by itself unless the stream is CLOSED (e.g. non-200 response).
			if (es.readyState === EventSource.CLOSED) {
				es.close();
				if (this.#stopped) return;
				const delay = Math.min(30_000, 1000 * 2 ** this.#retry++);
				this.#retryTimer = setTimeout(() => this.#connect(), delay);
			}
		};
	}
}
