import { json } from '@sveltejs/kit';
import { z } from 'zod';
import type { RequestHandler } from './$types';
import * as repo from '#lib/server/repo';
import { body, HttpError, providerSchema, respond } from '#lib/server/http';
import { testProvider } from '#lib/server/llm';

const draftSchema = z.object({
	kind: providerSchema,
	baseUrl: z.string().nullable().optional(),
	apiKey: z.string().nullable().optional(),
	/** Optional: when editing a saved provider, an omitted apiKey falls back to its stored key. */
	providerId: z.string().optional()
});

/** Validate an unsaved provider draft → { ok, latencyMs, models?: ModelInfo[], error? }. */
export const POST: RequestHandler = ({ request }) =>
	respond(async () => {
		const d = await body(request, draftSchema);
		const baseUrl = d.baseUrl?.trim() || null;
		if (d.kind === 'openai-compatible' && !baseUrl)
			throw new HttpError(400, 'baseUrl is required for openai-compatible providers');
		let apiKey = d.apiKey || null;
		if (d.apiKey === undefined && d.providerId)
			apiKey = repo.getProvider(d.providerId)?.apiKey ?? null;
		return json(await testProvider({ kind: d.kind, baseUrl, apiKey }));
	});
