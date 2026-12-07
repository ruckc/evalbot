import { json } from '@sveltejs/kit';
import { z } from 'zod';
import type { RequestHandler } from './$types';
import * as repo from '#lib/server/repo';
import { body, respond } from '#lib/server/http';
import { PAYLOAD_MB_MAX, PAYLOAD_MB_MIN } from '#lib/server/payloads';

const assistantSchema = z
	.object({
		providerId: z.string().min(1).nullable(),
		model: z.string().min(1).nullable(),
		temperature: z.number().min(0).max(1),
		promptPresetId: z.string().nullable(),
		systemPrompt: z.string().max(repo.ASSISTANT_PROMPT_MAX)
	})
	.partial();

const diagnosticsSchema = z
	.object({
		capturePayloads: z.enum(['off', 'failures', 'all']),
		maxPayloadMB: z.number().int().min(PAYLOAD_MB_MIN).max(PAYLOAD_MB_MAX)
	})
	.partial();

const integritySchema = z
	.object({
		hiddenTextPolicy: z.enum(['exclude', 'annotate', 'include']),
		screening: z
			.object({
				enabled: z.boolean(),
				providerId: z.string().min(1).nullable(),
				model: z.string().min(1).nullable(),
				autoOnUpload: z.boolean(),
				minConfidence: z.number().min(0).max(1)
			})
			.partial()
	})
	.partial();

const L = repo.GRADING_LIMITS;
const gradingSchema = z
	.object({
		maxOutputTokens: z.number().int().min(L.maxOutputTokens.min).max(L.maxOutputTokens.max),
		requestTimeoutMinutes: z
			.number()
			.int()
			.min(L.requestTimeoutMinutes.min)
			.max(L.requestTimeoutMinutes.max)
	})
	.partial();

const patchSchema = z.object({
	assistant: assistantSchema.optional(),
	diagnostics: diagnosticsSchema.optional(),
	integrity: integritySchema.optional(),
	grading: gradingSchema.optional(),
	report: z
		.object({ providerId: z.string().min(1).nullable(), model: z.string().min(1).nullable() })
		.partial()
		.optional(),
	globalConcurrency: z.number().int().min(1).max(64).optional(),
	disagreementThreshold: z.number().min(0).max(1).optional()
});

/** → AppSettings */
export const GET: RequestHandler = () => respond(() => json(repo.getSettings()));

/**
 * { assistant?: Partial<AssistantConfig>, diagnostics?: Partial<DiagnosticsSettings>, integrity?:
 * { hiddenTextPolicy?, screening?: Partial<IntegritySettings['screening']> }, globalConcurrency?,
 * disagreementThreshold? } → AppSettings. Assistant, diagnostics and integrity fields are merged
 * (capturePayloads off|failures|all, maxPayloadMB integer 10..10000); the repo validates provider/model
 * for the assistant and the screening model (400: provider must exist, model must be exposed).
 * providerId: null clears both. Changing hiddenTextPolicy or screening.minConfidence recomputes every
 * submission's content hash: grades of submissions whose judge-facing text changes become stale.
 */
export const PATCH: RequestHandler = ({ request }) =>
	respond(async () => json(repo.updateSettings(await body(request, patchSchema))));
