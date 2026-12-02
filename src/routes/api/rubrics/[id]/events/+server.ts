import type { RequestHandler } from './$types';
import type { LiveEvent } from '#lib/types';
import * as repo from '#lib/server/repo';
import { subscribe } from '#lib/server/events';
import { queueStatus } from '#lib/server/engine';

const HEARTBEAT_MS = 15_000;

/** SSE stream of LiveEvent JSON (one per `data:` line). Sends the current queue status on connect. */
export const GET: RequestHandler = ({ params, request }) => {
	if (!repo.getRubric(params.id)) return new Response('Rubric not found', { status: 404 });
	const rubricId = params.id;
	const enc = new TextEncoder();
	let cleanup = () => {};

	const stream = new ReadableStream<Uint8Array>({
		start(controller) {
			let closed = false;
			const send = (chunk: string) => {
				if (closed) return;
				try {
					controller.enqueue(enc.encode(chunk));
				} catch {
					cleanup();
				}
			};
			const sendEvent = (e: LiveEvent) => send(`data: ${JSON.stringify(e)}\n\n`);

			const unsubscribe = subscribe(rubricId, sendEvent);
			const timer = setInterval(() => send(`: heartbeat ${Date.now()}\n\n`), HEARTBEAT_MS);
			cleanup = () => {
				if (closed) return;
				closed = true;
				clearInterval(timer);
				unsubscribe();
				request.signal.removeEventListener('abort', cleanup);
				try {
					controller.close();
				} catch {
					/* already closed */
				}
			};
			request.signal.addEventListener('abort', cleanup);

			send('retry: 3000\n: connected\n\n');
			try {
				sendEvent({ type: 'queue', ...queueStatus(rubricId) });
			} catch (e) {
				console.error('[sse] queueStatus failed', e);
			}
		},
		cancel() {
			cleanup();
		}
	});

	return new Response(stream, {
		headers: {
			'content-type': 'text/event-stream; charset=utf-8',
			'cache-control': 'no-cache, no-transform',
			connection: 'keep-alive',
			'x-accel-buffering': 'no'
		}
	});
};
