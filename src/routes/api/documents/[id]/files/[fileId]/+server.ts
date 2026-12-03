import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import * as repo from '#lib/server/repo';
import { notFound, respond } from '#lib/server/http';
import { fileResponse } from '#lib/server/pdfResponse';
import { deleteFileFromDocument } from '#lib/server/pdf';

/**
 * Serves one file of a submission: a PDF inline (`?download=1` → attachment), a .docx as an attachment.
 * Headers: `Content-Security-Policy: sandbox`, `X-Content-Type-Options: nosniff`.
 */
export const GET: RequestHandler = ({ params, url }) =>
	respond(async () => {
		const stored = repo.getDocumentFile(params.id, params.fileId) ?? notFound('File');
		return fileResponse(stored.path, stored.file.filename, stored.file.kind, {
			download: url.searchParams.get('download') === '1'
		});
	});

/**
 * Removes one file (409 if it is the submission's last) → { document }. Existing grades are kept and
 * become stale (the submission's contentHash changes).
 */
export const DELETE: RequestHandler = ({ params }) =>
	respond(async () => {
		if (!repo.getDocumentFile(params.id, params.fileId)) notFound('File');
		return json({ document: await deleteFileFromDocument(params.id, params.fileId) });
	});
