import type { RequestHandler } from './$types';
import { respond } from '#lib/server/http';
import { purgePayloads } from '#lib/server/payloads';

/** Delete every captured payload; the request log itself stays (payloadCount → 0) → 204. */
export const DELETE: RequestHandler = () =>
	respond(() => {
		purgePayloads();
		return new Response(null, { status: 204 });
	});
