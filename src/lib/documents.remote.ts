// Submission text (remote functions): per page, what extraction read vs what the judges receive, and
// pages cut by a judge's document budget. See #lib/server/engine/documentText.
import { error } from '@sveltejs/kit';
import { query } from '$app/server';
import { z } from 'zod';
import { RepoError } from '#lib/server/repo';
import { submissionText as load } from '#lib/server/engine/documentText';

export const submissionText = query(z.string().min(1), (documentId) => {
	try {
		return load(documentId);
	} catch (e) {
		if (e instanceof RepoError) error(e.status, e.message);
		throw e;
	}
});
