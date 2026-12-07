// Submission text and document budgets (remote functions): per page, what extraction read vs what the
// judges receive; which submissions are too large for some judges (grading never cuts them); and
// excluding files (e.g. annexes) from what the judges receive. See #lib/server/engine/documentText.
import { error } from '@sveltejs/kit';
import { command, query } from '$app/server';
import { z } from 'zod';
import * as repo from '#lib/server/repo';
import { RepoError } from '#lib/server/repo';
import { madeOnCutDocument } from '#lib/server/scoring';
import {
	oversizedSubmissions,
	submissionFit,
	submissionText as load
} from '#lib/server/engine/documentText';

function asHttp<T>(fn: () => T): T {
	try {
		return fn();
	} catch (e) {
		if (e instanceof RepoError) error(e.status, e.message);
		throw e;
	}
}

export const submissionText = query(z.string().min(1), (documentId) =>
	asHttp(() => load(documentId))
);

/**
 * For the Submissions tab: submissions too large for some enabled judges (they won't be graded by
 * them as they are), and how many done grades were made on cut documents (outdated: regrade them).
 */
export const documentBudgets = query(z.string().min(1), (rubricId) =>
	asHttp(() => ({
		oversized: oversizedSubmissions(rubricId),
		cutGrades: repo.listGrades(rubricId).filter((g) => g.status === 'done' && madeOnCutDocument(g))
			.length
	}))
);

/**
 * Include or exclude one file of a submission from what the judges receive. → the submission's fit
 * for the enabled judges afterwards (grades made with the other choice become outdated).
 */
export const setFileExcluded = command(
	z.object({ documentId: z.string().min(1), fileId: z.string().min(1), excluded: z.boolean() }),
	({ documentId, fileId, excluded }) =>
		asHttp(() => {
			const doc = repo.setFileExcluded(documentId, fileId, excluded);
			void documentBudgets(doc.rubricId).refresh();
			return submissionFit(
				doc,
				repo.listJudges().filter((j) => j.enabled)
			);
		})
);
