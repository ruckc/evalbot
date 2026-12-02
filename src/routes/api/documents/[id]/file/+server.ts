import type { RequestHandler } from './$types';
import * as repo from '#lib/server/repo';
import { notFound, respond } from '#lib/server/http';
import { pdfResponse } from '#lib/server/pdfResponse';

/** Serves the submission's first file (compatibility; use /files/[fileId] for a specific one). */
export const GET: RequestHandler = ({ params }) =>
	respond(async () => {
		if (!repo.getDocument(params.id)) notFound('Document');
		const first = repo.listDocumentFiles(params.id)[0] ?? notFound('File');
		const stored = repo.getDocumentFile(params.id, first.id) ?? notFound('File');
		return pdfResponse(stored.path, stored.file.filename);
	});
