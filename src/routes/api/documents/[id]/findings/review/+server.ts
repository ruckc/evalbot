import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { body, respond } from '#lib/server/http';
import { findingReviewSchema, reviewFindings } from '#lib/server/reviews';

/**
 * Review integrity findings: body `{fingerprints: string[] (1..500), status: 'dismissed' | 'accepted' |
 * 'open', note?: string (≤ 2000)}`; 'open' removes the reviews. Unknown fingerprints for this
 * submission → 400. → `{findings: ReviewedFinding[], summary: IntegritySummary, judgeTextChanged:
 * boolean}`; publishes the `document` event. 'accepted' gives the finding's text to judges as ordinary
 * text (judge text + content hash change → grades stale, `judgeTextChanged` true); 'dismissed' only
 * hides the alert; 'open' restores the policy treatment.
 */
export const POST: RequestHandler = ({ params, request }) =>
	respond(async () => json(reviewFindings(params.id, await body(request, findingReviewSchema))));
