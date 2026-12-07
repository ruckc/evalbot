import { json } from '@sveltejs/kit';
import { z } from 'zod';
import type { RequestHandler } from './$types';
import * as repo from '#lib/server/repo';
import {
	body,
	notFound,
	providerConcurrencySchema,
	providerSchema,
	respond
} from '#lib/server/http';

const patchSchema = z.object({
	label: z.string().trim().min(1).optional(),
	/** Only allowed while no judge uses the provider. */
	kind: providerSchema.optional(),
	baseUrl: z.string().nullable().optional(),
	/** omitted = keep; null or '' = clear; string = replace */
	apiKey: z.string().nullable().optional(),
	exposedModels: z.array(z.string().min(1)).optional(),
	maxConcurrency: providerConcurrencySchema.optional(),
	/** null clears it (env / kind default). The repo checks the range. */
	maxDocChars: z.number().int().nullable().optional(),
	structuredOutput: z.enum(['auto', 'json_schema', 'json_object', 'prompt']).optional()
});

export const GET: RequestHandler = ({ params }) =>
	respond(() => {
		const p = repo.getProvider(params.id) ?? notFound('Provider');
		return json(repo.toPublicProvider(p));
	});

export const PATCH: RequestHandler = ({ params, request }) =>
	respond(async () => {
		const patch = await body(request, patchSchema);
		return json(repo.toPublicProvider(repo.updateProvider(params.id, patch)));
	});

export const DELETE: RequestHandler = ({ params }) =>
	respond(() => {
		if (!repo.getProvider(params.id)) notFound('Provider');
		repo.deleteProvider(params.id);
		return new Response(null, { status: 204 });
	});
