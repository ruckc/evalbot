import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { respond } from '#lib/server/http';
import { resumeQueue } from '#lib/server/engine';

/** Resume the work queue: queued items start again in order. → { counts } */
export const POST: RequestHandler = () => respond(() => json({ counts: resumeQueue() }));
