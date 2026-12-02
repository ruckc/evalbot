import type { RequestHandler } from './$types';
import * as repo from '#lib/server/repo';
import { notFound, respond } from '#lib/server/http';
import { json } from '@sveltejs/kit';

export const GET: RequestHandler = ({ params }) =>
	respond(() => json(repo.getDocument(params.id) ?? notFound('Document')));

/** Deletes the document, its pages, grades and file. */
export const DELETE: RequestHandler = ({ params }) =>
	respond(() => {
		if (!repo.getDocument(params.id)) notFound('Document');
		repo.deleteDocument(params.id);
		return new Response(null, { status: 204 });
	});
