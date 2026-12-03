import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import * as repo from '#lib/server/repo';
import { listFindings } from '#lib/server/integrity';
import { notFound, respond } from '#lib/server/http';

/**
 * Integrity findings of a submission → DocumentFinding[] (optionally `?fileId=` one file), ordered by
 * file, source ('scan' before 'screen'), severity (high first) and scan order. Screening findings below
 * settings.integrity.screening.minConfidence are omitted. Excerpts are display-safe text (render as text,
 * never as HTML/markdown).
 */
export const GET: RequestHandler = ({ params, url }) =>
	respond(() => {
		const doc = repo.getDocument(params.id) ?? notFound('Document');
		const fileId = url.searchParams.get('fileId') || undefined;
		if (fileId && !doc.files.some((f) => f.id === fileId)) notFound('File');
		return json(
			listFindings(doc.id, {
				fileId,
				minConfidence: repo.getSettings().integrity.screening.minConfidence
			})
		);
	});
