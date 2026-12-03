import type { RequestHandler } from './$types';
import * as repo from '#lib/server/repo';
import { notFound, respond } from '#lib/server/http';
import { fileResponse } from '#lib/server/pdfResponse';

/** Serves the submission's first file (compatibility; use /files/[fileId] for a specific one). */
export const GET: RequestHandler = ({ params, url }) =>
	respond(async () => {
		if (!repo.getDocument(params.id)) notFound('Document');
		const first = repo.listDocumentFiles(params.id)[0] ?? notFound('File');
		const stored = repo.getDocumentFile(params.id, first.id) ?? notFound('File');
		return fileResponse(stored.path, stored.file.filename, stored.file.kind, {
			download: url.searchParams.get('download') === '1'
		});
	});
