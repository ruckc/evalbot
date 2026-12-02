import { json } from '@sveltejs/kit';
import { z } from 'zod';
import type { RequestHandler } from './$types';
import * as repo from '#lib/server/repo';
import { body, HttpError, notFound, respond } from '#lib/server/http';
import { resolveAssistant, compileCriterion, compileRubric } from '#lib/server/engine';

const schema = z.object({ criterionIds: z.array(z.string()).optional() });

/**
 * Starts compilation in the background and returns 202 immediately; progress arrives as `criterion`
 * SSE events (compileStatus → 'compiled' / 'error'). Compiling can take minutes for a large rubric.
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
			void (async () => {
				for (const cid of criterionIds) {
					try {
						await compileCriterion(rubricId, cid);
					} catch (e) {
						console.error('[compile] criterion', cid, e);
					}
				}
			})();
		} else {
			compileRubric(rubricId).catch((e: unknown) => console.error('[compile] rubric', rubricId, e));
		}
		return json({ ok: true, started: criterionIds?.length ?? 'all' }, { status: 202 });
	});
