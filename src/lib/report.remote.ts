// Report summaries (remote functions): how many of a rubric's submission × criterion summaries are up
// to date, and queueing the missing / outdated ones for the report model.
import { error } from '@sveltejs/kit';
import { command, query } from '$app/server';
import { z } from 'zod';
import {
	enqueueSummaries,
	REPORT_NOT_CONFIGURED,
	summaryStatus
} from '#lib/server/engine/reportSummary';

/** → { cells, ready, pending } for the rubric (cells = submission × criterion with a done grade). */
export const reportSummaryStatus = query(z.string().min(1), (rubricId) => summaryStatus(rubricId));

/**
 * Queue summaries for the rubric's submissions (or `documentIds`) whose summary is missing or out of
 * date. → { queued, upToDate, notGraded }. 400 when no report model is set.
 */
export const summarizeForReport = command(
	z.object({ rubricId: z.string().min(1), documentIds: z.array(z.string().min(1)).optional() }),
	({ rubricId, documentIds }) => {
		try {
			const r = enqueueSummaries(rubricId, documentIds);
			void reportSummaryStatus(rubricId).refresh();
			return r;
		} catch (e) {
			if (e instanceof Error && e.message === REPORT_NOT_CONFIGURED)
				error(400, REPORT_NOT_CONFIGURED);
			throw e;
		}
	}
);
