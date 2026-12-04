import { json } from '@sveltejs/kit';
import { z } from 'zod';
import type { RequestHandler } from './$types';
import * as repo from '#lib/server/repo';
import { body, notFound, personaSchema, respond } from '#lib/server/http';

// maxConcurrency is per provider now; a judge-level value from older clients is ignored (zod strips it).
const patchSchema = z.object({
	label: z.string().trim().min(1).optional(),
	providerId: z.string().min(1).optional(),
	model: z.string().min(1).optional(),
	enabled: z.boolean().optional(),
	temperature: z.number().min(0).max(2).optional(),
	persona: personaSchema.optional(),
	batchCriteria: z.boolean().optional(),
	/** null clears the cap (the client's default). */
	maxOutputTokens: z.number().int().min(256).max(1_000_000).nullable().optional()
});

export const GET: RequestHandler = ({ params }) =>
	respond(() => {
		const j = repo.getJudge(params.id) ?? notFound('Judge');
		return json(repo.toPublicJudge(j));
	});

/** → { judge: PublicJudgeConfig, staleCells } — staleCells = this judge's done grades (all rubrics) now stale. */
export const PATCH: RequestHandler = ({ params, request }) =>
	respond(async () => {
		const patch = await body(request, patchSchema);
		const j = repo.updateJudge(params.id, patch);
		return json({ judge: repo.toPublicJudge(j), staleCells: repo.countJudgeStaleGrades(j.id) });
	});

export const DELETE: RequestHandler = ({ params }) =>
	respond(() => {
		repo.deleteJudge(params.id);
		return new Response(null, { status: 204 });
	});
