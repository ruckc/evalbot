import type { RequestHandler } from './$types';
import type { ActivityEvent } from '#lib/types';
import { subscribeGlobal } from '#lib/server/events';

const HEARTBEAT_MS = 15_000;

/** SSE stream of ActivityEvent JSON (one per `data:` line): every LLM request insert and update. */
export const GET: RequestHandler = ({ request }) => {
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
			const sendEvent = (e: ActivityEvent) => send(`data: ${JSON.stringify(e)}\n\n`);

			const unsubscribe = subscribeGlobal(sendEvent);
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
