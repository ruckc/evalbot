import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import * as repo from '#lib/server/repo';
import { HttpError, notFound, respond } from '#lib/server/http';
import { rejectProposal } from '#lib/server/engine';

export const POST: RequestHandler = ({ params }) =>
	respond(() => {
		const p = repo.getProposal(params.id) ?? notFound('Proposal');
		if (p.status !== 'pending') throw new HttpError(409, `Proposal already ${p.status}`);
		rejectProposal(params.id);
		return json({ ok: true });
	});
