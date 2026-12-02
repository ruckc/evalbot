import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import * as repo from '#lib/server/repo';
import { notFound, respond } from '#lib/server/http';

/** → DocumentPage[] (fileId, fileName, page, text), ordered by file order then page. */
export const GET: RequestHandler = ({ params }) =>
	respond(() => {
		if (!repo.getDocument(params.id)) notFound('Document');
		return json(repo.getDocumentPages(params.id));
	});
