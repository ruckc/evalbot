import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { notFound, respond } from '#lib/server/http';
import { getRequest } from '#lib/server/requestLog';

/** One logged LLM request → LlmRequestLog (with payloadCount) | 404. */
export const GET: RequestHandler = ({ params }) =>
	respond(() => json(getRequest(params.id) ?? notFound('Request')));
