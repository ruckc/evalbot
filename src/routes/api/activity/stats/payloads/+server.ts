import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { respond } from '#lib/server/http';
import { payloadStats } from '#lib/server/payloads';

/** Stored payload totals → { count, compressedBytes, requests } (settings UI). */
export const GET: RequestHandler = () => respond(() => json(payloadStats()));
