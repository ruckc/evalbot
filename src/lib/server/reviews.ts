// Reviewing integrity findings (POST /api/documents/[id]/findings/review): a reviewer dismisses or
// accepts findings by fingerprint, or reopens them.
// - dismissed: hides the alert only (findings list + badge counts); judge text unchanged.
// - accepted: the content is legitimate — its hidden text goes to judges as ordinary text and its
//   screening flag is lifted (integrity.judgeView), so the content hash changes and grades go stale.
// - open: back to the hidden-text policy treatment.
import { z } from 'zod';
import type { IntegritySummary, ReviewedFinding } from '#lib/types';
import { publish } from './events';
import * as integrity from './integrity';
import * as repo from './repo';

export const findingReviewSchema = z.object({
	fingerprints: z.array(z.string().min(1).max(128)).min(1).max(500),
	status: z.enum(['dismissed', 'accepted', 'open']),
	note: z.string().max(2000).optional()
});
export type FindingReviewInput = z.infer<typeof findingReviewSchema>;

/** Findings with reviews (GET /api/documents/[id]/findings, optionally one file). */
export function reviewedFindings(documentId: string, fileId?: string): ReviewedFinding[] {
	return integrity.listFindings(documentId, {
		fileId,
		minConfidence: repo.getSettings().integrity.screening.minConfidence
	});
}

/** The submission's summary (all zero when it was never scanned). */
function summaryOf(documentId: string): IntegritySummary {
	return (
		repo.getDocument(documentId)?.integrity ?? {
			documentId,
			findings: 0,
			high: 0,
			warning: 0,
			info: 0,
			hiddenChars: 0,
			scannedAt: null,
			scannerVersion: null,
			reviewed: { accepted: 0, dismissed: 0 }
		}
	);
}

/**
 * Apply a review to fingerprints of a submission. 404 for an unknown submission, 400 for invalid input
 * or fingerprints the submission has no finding for. Publishes the `document` event (summary counts
 * changed) and returns the findings + summary.
 */
export function reviewFindings(
	documentId: string,
	input: unknown
): { findings: ReviewedFinding[]; summary: IntegritySummary; judgeTextChanged: boolean } {
	const doc = repo.getDocument(documentId);
	if (!doc) throw new repo.RepoError('Document not found', 404);
	const parsed = findingReviewSchema.safeParse(input);
	if (!parsed.success)
		throw new repo.RepoError('Invalid request: ' + z.prettifyError(parsed.error), 400);
	const { status, note } = parsed.data;
	const fingerprints = [...new Set(parsed.data.fingerprints)];
	const known = integrity.documentFingerprints(documentId);
	const unknown = fingerprints.filter((f) => !known.has(f));
	if (unknown.length)
		throw new repo.RepoError(
			`Unknown finding fingerprint${unknown.length === 1 ? '' : 's'} for this submission: ${unknown.slice(0, 5).join(', ')}${unknown.length > 5 ? ', …' : ''}`,
			400
		);
	integrity.setFindingReviews(documentId, fingerprints, status, note ?? '');
	// Accepting (or un-accepting) changes the judge-facing text and therefore the content hash, which
	// makes the submission's grades stale — exactly like a rescan that changes the judge text (no
	// regrade is queued). Dismissing an open finding leaves both unchanged.
	const judgeTextChanged = repo.refreshContentHash(documentId) !== doc.contentHash;
	const updated = repo.getDocument(documentId);
	if (updated) publish(updated.rubricId, { type: 'document', document: updated });
	return {
		findings: reviewedFindings(documentId),
		summary: summaryOf(documentId),
		judgeTextChanged
	};
}
