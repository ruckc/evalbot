import { json } from '@sveltejs/kit';
import { z } from 'zod';
import type { RequestHandler } from './$types';
import { body, HttpError, respond } from '#lib/server/http';
import { cancelQueueItems } from '#lib/server/engine';

const id = z.string().min(1);
const schema = z.object({
	keys: z.array(id).max(10_000).optional(),
	rubricId: id.optional(),
	documentId: id.optional(),
	criterionId: id.optional(),
	judgeId: id.optional(),
	kind: z.enum(['grade', 'compile', 'screen', 'summary']).optional(),
	all: z.boolean().optional()
});

/**
 * Cancel pending/running work. Every given selector must match; `all: true` with no other selector
 * cancels everything. → { cancelled }
 */
export const POST: RequestHandler = ({ request }) =>
	respond(async () => {
		const f = await body(request, schema);
		const selector =
			Boolean(f.keys?.length) ||
			f.rubricId !== undefined ||
			f.documentId !== undefined ||
			f.criterionId !== undefined ||
			f.judgeId !== undefined ||
			f.kind !== undefined;
		if (!selector && f.all !== true)
			throw new HttpError(
				400,
				'Give keys, rubricId, documentId, criterionId, judgeId, kind or all: true'
			);
		return json({ cancelled: cancelQueueItems(f) });
	});
