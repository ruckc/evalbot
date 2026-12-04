import { json } from '@sveltejs/kit';
import { z } from 'zod';
import type { RequestHandler } from './$types';
import * as repo from '#lib/server/repo';
import { body, personaSchema, respond } from '#lib/server/http';
import { DEFAULT_PERSONA } from '#lib/personas';

// maxConcurrency is per provider now; a judge-level value from older clients is ignored (zod strips it).
const createSchema = z.object({
	label: z.string().trim().min(1),
	providerId: z.string().min(1),
	model: z.string().min(1),
	enabled: z.boolean().optional(),
	temperature: z.number().min(0).max(2).optional(),
	persona: personaSchema.optional(),
	batchCriteria: z.boolean().optional(),
	maxOutputTokens: z.number().int().min(256).max(1_000_000).nullable().optional()
});

export const GET: RequestHandler = () =>
	respond(() => {
		const providers = new Map(repo.listProviders().map((p) => [p.id, p]));
		return json(repo.listJudges().map((j) => repo.toPublicJudge(j, providers.get(j.providerId))));
	});

export const POST: RequestHandler = ({ request }) =>
	respond(async () => {
		const input = await body(request, createSchema);
		const judge = repo.createJudge({ ...input, persona: input.persona ?? { ...DEFAULT_PERSONA } });
		return json(repo.toPublicJudge(judge), { status: 201 });
	});
