import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { notFound, respond } from '#lib/server/http';
import { getRequest } from '#lib/server/requestLog';
import { captureDecisionFor } from '#lib/server/captureDiagnostics';

/** One logged LLM request → LlmRequestLog (with payloadCount + captureDecision when known) | 404. */
export const GET: RequestHandler = ({ params }) =>
	respond(() => {
		const r = getRequest(params.id) ?? notFound('Request');
		return json({ ...r, captureDecision: captureDecisionFor(r.id) });
	});
