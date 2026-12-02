import type { RequestHandler } from './$types';
import { notFound, respond } from '#lib/server/http';
import { requestBundle } from '#lib/server/requestLog';

/**
 * Downloadable debug bundle for one request: { exportedAt, app: {name, version}, request, payloads,
 * provider: {id, kind, label, baseUrl} } — credentials are never included.
 */
export const GET: RequestHandler = ({ params }) =>
	respond(() => {
		const bundle = requestBundle(params.id) ?? notFound('Request');
		const safeId = params.id.replace(/[^A-Za-z0-9_-]/g, '_');
		return new Response(JSON.stringify(bundle, null, 2), {
			headers: {
				'content-type': 'application/json; charset=utf-8',
				'content-disposition': `attachment; filename="evalbot-request-${safeId}.json"`,
				'cache-control': 'no-store'
			}
		});
	});
