import { json } from '@sveltejs/kit';
import { z } from 'zod';
import type { RequestHandler } from './$types';
import * as repo from '#lib/server/repo';
import { body, respond } from '#lib/server/http';

const assistantSchema = z
	.object({
		providerId: z.string().min(1).nullable(),
		model: z.string().min(1).nullable(),
		temperature: z.number().min(0).max(1),
		promptPresetId: z.string().nullable(),
		systemPrompt: z.string().max(repo.ASSISTANT_PROMPT_MAX)
	})
	.partial();

const patchSchema = z.object({
	assistant: assistantSchema.optional(),
	globalConcurrency: z.number().int().min(1).max(64).optional(),
	disagreementThreshold: z.number().min(0).max(1).optional()
});

/** → AppSettings */
export const GET: RequestHandler = () => respond(() => json(repo.getSettings()));

/**
 * { assistant?: Partial<AssistantConfig>, globalConcurrency?, disagreementThreshold? } → AppSettings.
 * Assistant fields are merged; the repo validates provider/model (400). providerId: null clears both.
 */
export const PATCH: RequestHandler = ({ request }) =>
	respond(async () => json(repo.updateSettings(await body(request, patchSchema))));
