import { json } from '@sveltejs/kit';
import { z } from 'zod';
import type { RequestHandler } from './$types';
import * as repo from '#lib/server/repo';
import { body, HttpError, notFound, respond } from '#lib/server/http';
import { resolveAssistant, compileTargets, startCompileJobs } from '#lib/server/engine';

const schema = z.object({ criterionIds: z.array(z.string()).optional() });

/**
 * Starts compilation in the background and returns 202 immediately; progress arrives as `criterion`
 * SSE events (compileStatus → 'compiled' / 'error'). Each criterion is a `compile:<criterionId>` item in
 * GET /api/queue (cancellable via POST /api/queue/cancel); criteria already being compiled are skipped.
 * → { ok, started: 'all' | number, queued: string[] }
 */
export const POST: RequestHandler = ({ params, request }) =>
	respond(async () => {
		if (!repo.getRubric(params.id)) notFound('Rubric');
		const { criterionIds } = await body(request, schema);
		try {
			resolveAssistant();
		} catch (e) {
			throw new HttpError(400, (e as Error).message);
		}
		const rubricId = params.id;
		if (criterionIds?.length) {
			for (const cid of criterionIds) {
				const c = repo.getCriterion(cid);
				if (!c || c.rubricId !== rubricId) throw new HttpError(404, `Criterion not found: ${cid}`);
			}
		}
		const targets = compileTargets(rubricId, criterionIds).map((c) => c.id);
		// Explicit ids run one at a time (as before); a whole-rubric compile uses two workers.
		const { accepted } = startCompileJobs(rubricId, targets, criterionIds?.length ? 1 : 2);
		return json(
			{ ok: true, started: criterionIds?.length ?? 'all', queued: accepted },
			{ status: 202 }
		);
	});
