import { json } from '@sveltejs/kit';
import { z } from 'zod';
import type { RequestHandler } from './$types';
import type { RubricEdit } from '#lib/types';
import * as repo from '#lib/server/repo';
import { body, respond, rubricEditSchema } from '#lib/server/http';

const schema = z.object({
	edits: z.array(rubricEditSchema).min(1),
	summary: z.string().optional()
});

function describe(edits: RubricEdit[]): string {
	const ops = [...new Set(edits.map((e) => e.op.replace(/_/g, ' ')))];
	return `Edited rubric (${ops.join(', ')})`;
}

/** body {edits, summary?} → { rubric, criteria, change, affectedCriterionIds, createdCriterionIds } */
export const POST: RequestHandler = ({ params, request }) =>
	respond(async () => {
		const input = await body(request, schema);
		const edits = input.edits as RubricEdit[];
		const res = repo.applyEdits(params.id, edits, {
			summary: input.summary?.trim() || describe(edits),
			source: 'editor'
		});
		return json(res);
	});
