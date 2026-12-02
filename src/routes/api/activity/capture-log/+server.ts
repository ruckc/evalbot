import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { respond } from '#lib/server/http';
import { listCaptureDecisions } from '#lib/server/captureDiagnostics';

/** In-memory capture decision log (last 200 finished requests) → CaptureDecision[], newest first. */
export const GET: RequestHandler = () => respond(() => json(listCaptureDecisions()));
