import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import type { EvalDocument } from '#lib/types';
import * as repo from '#lib/server/repo';
import { HttpError, notFound, respond } from '#lib/server/http';
import { ingestPdf } from '#lib/server/pdf';

/** adapter-node errors the body stream with a SvelteKitError(413) when BODY_SIZE_LIMIT is exceeded. */
function isTooLarge(e: unknown): boolean {
	for (let x: unknown = e, i = 0; x && i < 3; i++) {
		if (typeof x === 'object' && (x as { status?: unknown }).status === 413) return true;
		x = (x as { cause?: unknown }).cause;
	}
	return false;
}

export const GET: RequestHandler = ({ params }) =>
	respond(() => {
		if (!repo.getRubric(params.id)) notFound('Rubric');
		return json(repo.listDocuments(params.id));
	});

/**
 * multipart/form-data, field "files" (one or more PDFs) → EvalDocument[] (status ready/error).
 * Large uploads are capped by adapter-node's BODY_SIZE_LIMIT env; `npm start` (scripts/start.js) defaults
 * it to 512M. Exceeding it yields 413.
 */
export const POST: RequestHandler = ({ params, request }) =>
	respond(async () => {
		if (!repo.getRubric(params.id)) notFound('Rubric');
		let form: FormData;
		try {
			form = await request.formData();
		} catch (e) {
			if (isTooLarge(e)) throw new HttpError(413, 'File too large: raise BODY_SIZE_LIMIT');
			throw new HttpError(400, 'Expected multipart/form-data with field "files"');
		}
		const files = form.getAll('files').filter((f): f is File => f instanceof File);
		if (!files.length) throw new HttpError(400, 'No files uploaded (field "files")');
		const out: EvalDocument[] = [];
		for (const f of files) {
			const bytes = new Uint8Array(await f.arrayBuffer());
			const magic = new TextDecoder().decode(bytes.subarray(0, 1024));
			if (!magic.includes('%PDF-')) throw new HttpError(400, `${f.name} is not a PDF`);
			out.push(await ingestPdf(params.id, f.name || 'document.pdf', bytes));
		}
		return json(out, { status: 201 });
	});
