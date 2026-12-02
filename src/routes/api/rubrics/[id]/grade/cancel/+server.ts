import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { respond } from '#lib/server/http';
import { cancelGrading } from '#lib/server/engine';

export const POST: RequestHandler = ({ params }) =>
	respond(() => {
		// Grading only (kind 'grade'); POST /api/queue/cancel { rubricId } also cancels compiles.
		const cancelled = cancelGrading(params.id);
		return json({ ok: true, cancelled });
	});
