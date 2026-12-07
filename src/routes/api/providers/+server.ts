import { json } from '@sveltejs/kit';
import { z } from 'zod';
import type { RequestHandler } from './$types';
import * as repo from '#lib/server/repo';
import { body, providerConcurrencySchema, providerSchema, respond } from '#lib/server/http';

const createSchema = z.object({
	label: z.string().trim().min(1),
	kind: providerSchema,
	baseUrl: z.string().nullable().optional(),
	apiKey: z.string().nullable().optional(),
	maxConcurrency: providerConcurrencySchema.optional(),
	maxDocChars: z.number().int().nullable().optional(),
	structuredOutput: z.enum(['auto', 'json_schema', 'json_object', 'prompt']).optional()
});

export const GET: RequestHandler = () =>
	respond(() => json(repo.listProviders().map(repo.toPublicProvider)));

export const POST: RequestHandler = ({ request }) =>
	respond(async () => {
		const input = await body(request, createSchema);
		const p = repo.createProvider(input);
		return json(repo.toPublicProvider(p), { status: 201 });
	});
