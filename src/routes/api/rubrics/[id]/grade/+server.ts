import { json } from '@sveltejs/kit';
import { z } from 'zod';
import type { RequestHandler } from './$types';
import * as repo from '#lib/server/repo';
import { body, idList, notFound, respond } from '#lib/server/http';
import { enqueueGrading } from '#lib/server/engine';

const schema = z.object({
	documentIds: idList,
	criterionIds: idList,
	judgeIds: idList,
	onlyStale: z.boolean().optional()
});

/** → { queued } */
export const POST: RequestHandler = ({ params, request }) =>
	respond(async () => {
		if (!repo.getRubric(params.id)) notFound('Rubric');
		const opts = await body(request, schema);
		return json(enqueueGrading(params.id, opts));
	});
