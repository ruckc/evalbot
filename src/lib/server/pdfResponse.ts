import { readFile } from 'node:fs/promises';
import type { DocumentFile } from '#lib/types';
import { HttpError } from './http';

export const DOCX_CONTENT_TYPE =
	'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

/**
 * Serve a stored submission file with a safe content-disposition filename: PDFs inline (unless
 * `download`), .docx always as an attachment (browsers can't display it). Submissions are untrusted:
 * `Content-Security-Policy: sandbox` makes a directly opened file an opaque-origin document without
 * scripts, forms, popups or same-origin access (pdf.js in the app reads the bytes with fetch, which the
 * header does not affect); `nosniff` stops content-type guessing.
 */
export async function fileResponse(
	path: string,
	filename: string,
	kind: DocumentFile['kind'] = 'pdf',
	opts: { download?: boolean } = {}
): Promise<Response> {
	let bytes: Buffer;
	try {
		bytes = await readFile(path);
	} catch {
		throw new HttpError(404, 'File missing on disk');
	}
	const docx = kind === 'docx';
	// ASCII fallback (no quotes/backslashes/control chars/non-ASCII) + RFC 5987 UTF-8 form.
	const ascii =
		// eslint-disable-next-line no-control-regex
		filename.replace(/["\\\u0000-\u001f\u007f-￿]/g, '_') ||
		(docx ? 'document.docx' : 'document.pdf');
	return new Response(new Uint8Array(bytes), {
		headers: {
			'content-type': docx ? DOCX_CONTENT_TYPE : 'application/pdf',
			'content-length': String(bytes.byteLength),
			'content-disposition': `${docx || opts.download ? 'attachment' : 'inline'}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`,
			'cache-control': 'private, max-age=3600',
			'content-security-policy': 'sandbox',
			'x-content-type-options': 'nosniff'
		}
	});
}

/** Serve a stored PDF inline (compatibility wrapper). */
export function pdfResponse(path: string, filename: string): Promise<Response> {
	return fileResponse(path, filename, 'pdf');
}
