import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { respond } from '#lib/server/http';
import { clearRequests, listRequests, parseActivityQuery } from '#lib/server/requestLog';

/**
 * LLM request log, newest first.
 * ?limit (1..1000, default 100) &before=<nextCursor> &purpose &providerId &judgeId &rubricId &documentId
 * &criterionId &status &since &until (ISO) &hasPayloads=1 → { requests: LlmRequestLog[], nextCursor: string | null }
 */
export const GET: RequestHandler = ({ url }) =>
	respond(() => {
		return json(listRequests(parseActivityQuery(url)));
	});

/** Clear the whole log (captured payloads included) → 204. */
export const DELETE: RequestHandler = () =>
	respond(() => {
		clearRequests();
		return new Response(null, { status: 204 });
	});
