import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import * as repo from '#lib/server/repo';
import { rescanDocument } from '#lib/server/scanning';
import { notFound, respond } from '#lib/server/http';

/**
 * Re-run the integrity scan of every ready file of the submission (text extraction is unchanged)
 * → { document: EvalDocument }. When the scanned content changed, screening results are dropped (and
 * re-queued with autoOnUpload); grades go stale only if the judge-facing text changed.
 */
export const POST: RequestHandler = ({ params }) =>
	respond(async () => {
		if (!repo.getDocument(params.id)) notFound('Document');
		return json({ document: await rescanDocument(params.id) });
	});
