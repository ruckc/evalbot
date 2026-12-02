import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import * as repo from '#lib/server/repo';
import { notFound, respond } from '#lib/server/http';
import { testProvider } from '#lib/server/llm';
import { trackProviderTest } from '#lib/server/requestLog';

/**
 * Fetch the provider's models live and store them. Never auto-exposes models.
 * → { ok, latencyMs, provider: PublicProviderConfig, error? }  (200 even when the provider is unreachable)
 */
export const POST: RequestHandler = ({ params }) =>
	respond(async () => {
		const p = repo.getProvider(params.id) ?? notFound('Provider');
		const r = await trackProviderTest(
			{ providerId: p.id, providerLabel: p.label, providerKind: p.kind },
			() => testProvider(p)
		);
		const saved = r.ok
			? repo.setProviderModels(p.id, r.models ?? [], 'connected', null)
			: repo.setProviderModels(p.id, null, 'error', r.error ?? 'Unknown error');
		return json({
			ok: r.ok,
			latencyMs: r.latencyMs,
			provider: repo.toPublicProvider(saved),
			...(r.error ? { error: r.error } : {})
		});
	});
