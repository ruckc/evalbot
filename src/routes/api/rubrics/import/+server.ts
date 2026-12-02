import { json } from '@sveltejs/kit';
import { z } from 'zod';
import type { RequestHandler } from './$types';
import * as repo from '#lib/server/repo';
import { body, levelSchema, respond } from '#lib/server/http';

const assumption = z.object({
	id: z.string().default(''),
	text: z.string(),
	source: z.enum(['user', 'chat']).default('user'),
	createdAt: z.string().default('')
});

const measure = z.object({
	id: z.string().default(''),
	question: z.string().min(1),
	kind: z.enum(['boolean', 'scale']),
	anchors: z.array(z.object({ value: z.number(), descriptor: z.string() })).default([]),
	maxValue: z.number().positive(),
	weight: z.number().nonnegative().default(1),
	evidenceGuidance: z.string().default('')
});

const schema = z.object({
	format: z.literal('evalbot-rubric').default('evalbot-rubric'),
	formatVersion: z.literal(1).default(1),
	rubric: z.object({
		name: z.string().min(1),
		description: z.string().default(''),
		context: z.string().default(''),
		assumptions: z.array(assumption).default([]),
		/** Absent in exports made before default levels existed → generic 0–4 set. */
		defaultLevels: z.array(levelSchema).optional()
	}),
	criteria: z
		.array(
			z.object({
				id: z.string().min(1),
				parentId: z.string().nullable().default(null),
				order: z.number().default(0),
				title: z.string().min(1),
				description: z.string().default(''),
				weight: z.number().nonnegative().default(1),
				scaleMin: z.number().default(0),
				scaleMax: z.number().default(4),
				levels: z.array(levelSchema).default([]),
				/** Absent in older exports → inherit iff levels/scale equal the rubric defaults. */
				levelsMode: z.enum(['inherit', 'custom']).optional(),
				assumptions: z.array(assumption).default([]),
				measures: z.array(measure).default([])
			})
		)
		.default([])
});

/** Body: the JSON produced by GET /api/rubrics/[id]/export?format=json → { rubric, criteria } (201). */
export const POST: RequestHandler = ({ request }) =>
	respond(async () => json(repo.importRubric(await body(request, schema)), { status: 201 }));
