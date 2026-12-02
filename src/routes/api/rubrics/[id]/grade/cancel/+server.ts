import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { respond } from '#lib/server/http';
import { cancelGrading } from '#lib/server/engine';

export const POST: RequestHandler = ({ params }) =>
	respond(() => {
		cancelGrading(params.id);
		return json({ ok: true });
	});
