import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import * as repo from '#lib/server/repo';
import { HttpError, notFound, respond } from '#lib/server/http';
import { applyProposal } from '#lib/server/engine';

/** → { affectedCriterionIds, regradeQueued } */
export const POST: RequestHandler = ({ params }) =>
	respond(async () => {
		const p = repo.getProposal(params.id) ?? notFound('Proposal');
		if (p.status !== 'pending') throw new HttpError(409, `Proposal already ${p.status}`);
		return json(await applyProposal(params.id));
	});
