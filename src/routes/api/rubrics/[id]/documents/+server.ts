import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import type { EvalDocument } from '#lib/types';
import * as repo from '#lib/server/repo';
import { HttpError, notFound, readUploads, respond } from '#lib/server/http';
import {
	ingestPrepared,
	prepareUpload,
	UploadRejected,
	type PreparedSubmission
} from '#lib/server/pdf';

export const GET: RequestHandler = ({ params }) =>
	respond(() => {
		if (!repo.getRubric(params.id)) notFound('Rubric');
		return json(repo.listDocuments(params.id));
	});

/**
 * multipart/form-data: field "files" (one or more PDFs, Word .docx files and/or .zip archives) and
 * optional field "zipMode" ('single' — default: one submission per zip with all its PDF/.docx files —
 * or 'split': one submission per file in the zip) → 201 EvalDocument[] (status ready/error).
 * Every file is validated before anything is stored: a file that is not a PDF/.docx/zip, or a rejected
 * Word file (macro-enabled .docm, password-protected, legacy .doc) → 400; a zip without PDF/.docx
 * files → 400 `{ message, skipped }`. Large uploads are capped by adapter-node's BODY_SIZE_LIMIT env;
 * `npm start` (scripts/start.js) defaults it to 512M. Exceeding it yields 413.
 */
export const POST: RequestHandler = ({ params, request }) =>
	respond(async () => {
		if (!repo.getRubric(params.id)) notFound('Rubric');
		const { form, files } = await readUploads(request);
		const mode = form.get('zipMode') ?? 'single';
		if (mode !== 'single' && mode !== 'split')
			throw new HttpError(400, 'zipMode must be "single" or "split"');
		const prepared: PreparedSubmission[] = [];
		for (const f of files) {
			const bytes = new Uint8Array(await f.arrayBuffer());
			try {
				prepared.push(...prepareUpload(f.name || 'document.pdf', bytes, { zipMode: mode }));
			} catch (e) {
				if (e instanceof UploadRejected)
					return json({ message: e.message, skipped: e.skipped }, { status: e.status });
				throw e;
			}
		}
		const out: EvalDocument[] = [];
		for (const s of prepared) out.push(await ingestPrepared(params.id, s));
		return json(out, { status: 201 });
	});
