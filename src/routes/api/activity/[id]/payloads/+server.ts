import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { notFound, respond } from '#lib/server/http';
import { getRequest } from '#lib/server/requestLog';
import { listPayloads } from '#lib/server/payloads';

/** Captured HTTP exchanges of one request (decompressed, in the order sent) → LlmPayload[] | 404. */
export const GET: RequestHandler = ({ params }) =>
	respond(() => {
		if (!getRequest(params.id)) notFound('Request');
		return json(listPayloads(params.id));
	});
