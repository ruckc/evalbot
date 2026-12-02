import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import * as repo from '#lib/server/repo';
import { notFound, respond } from '#lib/server/http';
import { reprocessDocument } from '#lib/server/pdf';

/**
 * Re-scan the retained original archive and ingest entries that are supported now (e.g. .docx) and
 * not already present → { document, added: DocumentFile[], stillSkipped: number }.
 * 409 { message } when the archive wasn't kept (uploads made before archives were retained).
 */
export const POST: RequestHandler = ({ params }) =>
	respond(async () => {
		if (!repo.getDocument(params.id)) notFound('Document');
		return json(await reprocessDocument(params.id));
	});
