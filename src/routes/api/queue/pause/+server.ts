import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { respond } from '#lib/server/http';
import { pauseQueue } from '#lib/server/engine';

/** Pause the work queue (persisted): nothing new starts, running items finish. → { counts } */
export const POST: RequestHandler = () => respond(() => json({ counts: pauseQueue() }));
