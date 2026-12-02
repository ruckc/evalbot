import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { respond } from '#lib/server/http';
import { listQueueItems, queueItemCounts } from '#lib/server/engine';

/** → { items: QueueItem[], counts: QueueCounts } — queued items (execution order) then running ones. */
export const GET: RequestHandler = () =>
	respond(() => json({ items: listQueueItems(), counts: queueItemCounts() }));
