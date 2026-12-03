import { json } from '@sveltejs/kit';
import { z } from 'zod';
import type { RequestHandler } from './$types';
import * as repo from '#lib/server/repo';
import { enqueueScreening } from '#lib/server/engine';
import { body, HttpError, idList, notFound, respond } from '#lib/server/http';

const schema = z.object({ documentIds: idList });

/**
 * Queue LLM injection screening for the rubric's ready submissions (or `documentIds`) → 202
 * { queued: string[] } (ids actually queued; already queued/running ones are skipped). 400 when
 * screening is off or no screening model is configured.
 */
export const POST: RequestHandler = ({ params, request }) =>
	respond(async () => {
		if (!repo.getRubric(params.id)) notFound('Rubric');
		const { documentIds } = await body(request, schema);
		try {
			return json(enqueueScreening(params.id, documentIds), { status: 202 });
		} catch (e) {
			throw new HttpError(400, (e as Error).message);
		}
	});
