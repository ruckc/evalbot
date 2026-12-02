import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import * as repo from '#lib/server/repo';
import { notFound, respond } from '#lib/server/http';
import { cancelQueueItems } from '#lib/server/engine';

/** → { rubric, criteria } */
export const GET: RequestHandler = ({ params }) =>
	respond(() => {
		const rubric = repo.getRubric(params.id) ?? notFound('Rubric');
		return json({ rubric, criteria: repo.listCriteria(params.id) });
	});

export const DELETE: RequestHandler = ({ params }) =>
	respond(() => {
		if (!repo.getRubric(params.id)) notFound('Rubric');
		try {
			cancelQueueItems({ rubricId: params.id }); // grading and compiles
		} catch (e) {
			console.error('[api] cancelQueueItems failed', e);
		}
		repo.deleteRubric(params.id);
		return new Response(null, { status: 204 });
	});
