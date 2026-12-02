import type { RequestHandler } from './$types';
import * as repo from '#lib/server/repo';
import { notFound, respond } from '#lib/server/http';
import { json } from '@sveltejs/kit';

export const GET: RequestHandler = ({ params }) =>
	respond(() => json(repo.getDocument(params.id) ?? notFound('Document')));

/** Deletes the submission, its files, pages, grades and stored PDFs. */
export const DELETE: RequestHandler = ({ params }) =>
	respond(() => {
		if (!repo.getDocument(params.id)) notFound('Document');
		repo.deleteDocument(params.id);
		return new Response(null, { status: 204 });
	});
