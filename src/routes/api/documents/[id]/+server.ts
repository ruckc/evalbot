import type { RequestHandler } from './$types';
import * as repo from '#lib/server/repo';
import { notFound, respond } from '#lib/server/http';
import { json } from '@sveltejs/kit';
import { cancelQueueItems } from '#lib/server/engine';

export const GET: RequestHandler = ({ params }) =>
	respond(() => json(repo.getDocument(params.id) ?? notFound('Document')));

/** Deletes the submission, its files, pages, grades and stored PDFs. */
export const DELETE: RequestHandler = ({ params }) =>
	respond(() => {
		if (!repo.getDocument(params.id)) notFound('Document');
		try {
			cancelQueueItems({ documentId: params.id }); // its pending/running grading cells
		} catch (e) {
			console.error('[api] cancelQueueItems failed', e);
		}
		repo.deleteDocument(params.id);
		return new Response(null, { status: 204 });
	});
