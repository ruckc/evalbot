import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import * as repo from '#lib/server/repo';
import { respond } from '#lib/server/http';

/** Copy a judge (label + " (copy)", same provider/model/temperature/persona, enabled) → 201 PublicJudgeConfig. */
export const POST: RequestHandler = ({ params }) =>
	respond(() => json(repo.toPublicJudge(repo.duplicateJudge(params.id)), { status: 201 }));
