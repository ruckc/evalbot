import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import * as repo from '#lib/server/repo';
import { notFound, readUploads, respond } from '#lib/server/http';
import {
	addFilesToDocument,
	prepareAddition,
	UploadRejected,
	type PreparedAddition
} from '#lib/server/pdf';

/** → DocumentFile[] of the submission, in order. */
export const GET: RequestHandler = ({ params }) =>
	respond(() => {
		if (!repo.getDocument(params.id)) notFound('Document');
		return json(repo.listDocumentFiles(params.id));
	});

/**
 * multipart/form-data field "files": PDFs, .docx files and/or .zip archives (a zip's PDF/.docx entries
 * are added) → { document, added: DocumentFile[], skipped: {path, reason}[] }. New files go after the
 * existing ones. A file already in the submission (same sha256) is skipped with a reason. Every upload
 * is validated first (400 { message, skipped? } like the upload endpoint). Existing grades are kept and
 * become stale (the submission's contentHash changes).
 */
export const POST: RequestHandler = ({ params, request }) =>
	respond(async () => {
		if (!repo.getDocument(params.id)) notFound('Document');
		const { files } = await readUploads(request);
		const additions: PreparedAddition[] = [];
		for (const f of files) {
			const bytes = new Uint8Array(await f.arrayBuffer());
			try {
				additions.push(prepareAddition(f.name || 'document.pdf', bytes));
			} catch (e) {
				if (e instanceof UploadRejected)
					return json({ message: e.message, skipped: e.skipped }, { status: e.status });
				throw e;
			}
		}
		return json(await addFilesToDocument(params.id, additions));
	});
