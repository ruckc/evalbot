import { json } from '@sveltejs/kit';
import { z } from 'zod';
import type { RequestHandler } from './$types';
import { body, notFound, respond } from '#lib/server/http';
import { runCaptureSelfTest } from '#lib/server/captureSelfTest';

const schema = z.object({ providerId: z.string().min(1) });

/**
 * Capture self-test: one tiny real call to the provider's first exposed model (or its model listing),
 * with payload capture forced on for that request → CaptureSelfTestReport {ok, steps, requestId}.
 */
export const POST: RequestHandler = ({ request }) =>
	respond(async () => {
		const { providerId } = await body(request, schema);
		return json((await runCaptureSelfTest(providerId)) ?? notFound('Provider'));
	});
