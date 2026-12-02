import { readFile } from 'node:fs/promises';
import { HttpError } from './http';

/** Serve a stored PDF inline with a safe content-disposition filename. */
export async function pdfResponse(path: string, filename: string): Promise<Response> {
	let bytes: Buffer;
	try {
		bytes = await readFile(path);
	} catch {
		throw new HttpError(404, 'File missing on disk');
	}
	// ASCII fallback (no quotes/backslashes/control chars/non-ASCII) + RFC 5987 UTF-8 form.
	// eslint-disable-next-line no-control-regex
	const ascii = filename.replace(/["\\\u0000-\u001f\u007f-￿]/g, '_') || 'document.pdf';
	return new Response(new Uint8Array(bytes), {
		headers: {
			'content-type': 'application/pdf',
			'content-length': String(bytes.byteLength),
			'content-disposition': `inline; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`,
			'cache-control': 'private, max-age=3600',
			'x-content-type-options': 'nosniff'
		}
	});
}
