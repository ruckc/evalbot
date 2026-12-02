import type { RequestHandler } from './$types';
import * as repo from '#lib/server/repo';
import { notFound, respond } from '#lib/server/http';
import { pdfResponse } from '#lib/server/pdfResponse';

/** Serves one PDF of a submission inline. */
export const GET: RequestHandler = ({ params }) =>
	respond(async () => {
		const stored = repo.getDocumentFile(params.id, params.fileId) ?? notFound('File');
		return pdfResponse(stored.path, stored.file.filename);
	});
