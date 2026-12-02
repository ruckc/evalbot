import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { respond } from '#lib/server/http';
import { parseActivityQuery, summarizeRequests } from '#lib/server/requestLog';

/**
 * Usage aggregates over the filtered log (same filters as GET /api/activity; limit/before ignored;
 * optional tzOffset minutes for day boundaries) →
 * { totals, byProvider (per provider + model), byJudge, byPurpose, byDay: { day: 'YYYY-MM-DD' } }.
 */
export const GET: RequestHandler = ({ url }) =>
	respond(() => {
		const q = parseActivityQuery(url);
		return json(summarizeRequests(q, q.tzOffset ?? 0));
	});
