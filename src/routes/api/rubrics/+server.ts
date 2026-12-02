import { json } from '@sveltejs/kit';
import { z } from 'zod';
import type { RequestHandler } from './$types';
import * as repo from '#lib/server/repo';
import { body, levelSchema, respond } from '#lib/server/http';

const createSchema = z.object({
	name: z.string().trim().min(1),
	description: z.string().optional(),
	context: z.string().optional(),
	/** 2..11 levels, unique integer scores, non-empty labels; defaults to the generic 0–4 set. */
	defaultLevels: z.array(levelSchema).optional()
});

export const GET: RequestHandler = () => respond(() => json(repo.listRubrics()));

export const POST: RequestHandler = ({ request }) =>
	respond(async () => json(repo.createRubric(await body(request, createSchema)), { status: 201 }));
