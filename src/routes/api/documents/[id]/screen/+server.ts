import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import * as repo from '#lib/server/repo';
import { enqueueScreening } from '#lib/server/engine';
import { HttpError, notFound, respond } from '#lib/server/http';

/**
 * Queue LLM injection screening of this submission (queue item "screen:<id>", kind 'screen') → 202
 * { queued: string[] } (empty when it is already queued/running or not ready). 400 when screening is
 * off or no screening model is configured.
 */
export const POST: RequestHandler = ({ params }) =>
	respond(() => {
		const doc = repo.getDocument(params.id) ?? notFound('Document');
		try {
			return json(enqueueScreening(doc.rubricId, [doc.id]), { status: 202 });
		} catch (e) {
			throw new HttpError(400, (e as Error).message);
		}
	});
