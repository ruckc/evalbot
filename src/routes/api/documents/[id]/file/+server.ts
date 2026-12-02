import { readFile } from 'node:fs/promises';
import type { RequestHandler } from './$types';
import * as repo from '#lib/server/repo';
import { uploadPath } from '#lib/server/db';
import { HttpError, notFound, respond } from '#lib/server/http';

export const GET: RequestHandler = ({ params }) =>
	respond(async () => {
		const doc = repo.getDocument(params.id) ?? notFound('Document');
		let bytes: Buffer;
		try {
			bytes = await readFile(uploadPath(doc.id));
		} catch {
			throw new HttpError(404, 'File missing on disk');
		}
		const safe = doc.filename.replace(/["\\\r\n]/g, '_');
		return new Response(new Uint8Array(bytes), {
			headers: {
				'content-type': 'application/pdf',
				'content-length': String(bytes.byteLength),
				'content-disposition': `inline; filename="${safe}"; filename*=UTF-8''${encodeURIComponent(doc.filename)}`,
				'cache-control': 'private, max-age=3600'
			}
		});
	});
