import { json } from '@sveltejs/kit';
import { z } from 'zod';
import type { RequestHandler } from './$types';
import * as repo from '#lib/server/repo';
import { body, HttpError, notFound, respond } from '#lib/server/http';
import { resolveAssistant, isChatBusy, startChatTurn } from '#lib/server/engine';

/** → { messages, proposals } */
export const GET: RequestHandler = ({ params }) =>
	respond(() => {
		if (!repo.getRubric(params.id)) notFound('Rubric');
		return json({
			messages: repo.listMessages(params.id),
			proposals: repo.listProposals(params.id)
		});
	});

const schema = z.object({ text: z.string().trim().min(1) });

/**
 * Starts a chat turn and returns `{ ok: true }` immediately (202). The engine's runChatTurn creates the
 * user + assistant messages itself; everything (chat-message, chat-delta, proposal) arrives over SSE.
 * Errors are logged server-side (the engine is expected to surface them as an assistant message).
 */
export const POST: RequestHandler = ({ params, request }) =>
	respond(async () => {
		if (!repo.getRubric(params.id)) notFound('Rubric');
		const { text } = await body(request, schema);
		try {
			resolveAssistant();
		} catch (e) {
			throw new HttpError(400, (e as Error).message);
		}
		if (isChatBusy(params.id))
			throw new HttpError(409, 'The assistant is still answering the previous message.');
		const { messageId } = startChatTurn(params.id, text);
		return json({ ok: true, messageId }, { status: 202 });
	});
