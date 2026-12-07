import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import type { Criterion } from '#lib/types';
import * as repo from '#lib/server/repo';
import { listFindings } from '#lib/server/integrity';
import { csvLine } from '#lib/server/csv';
import { HttpError, respond } from '#lib/server/http';
import { buildMatrix, leafCriteria } from '#lib/server/scoring';
import { buildReport, criterionPath, integritySummary } from '#lib/server/report/model';
import { renderReportPdf, renderSummaryReportPdf } from '#lib/server/report/pdf';

const round = (n: number | null, d = 3) =>
	n == null ? '' : String(Math.round(n * 10 ** d) / 10 ** d);

function slug(name: string) {
	return name.replace(/[^\w.-]+/g, '_').slice(0, 80) || 'rubric';
}

/**
 * A file download (kept as a route: remote functions don't serve file responses).
 * ?format=csv  → results matrix: one row per document, one column per leaf criterion (mean score across
 *               judges on the criterion's scale), then Total (0..100), Complete and Integrity (summary).
 *               Cells starting with = + - @ TAB CR are prefixed with ' (formula injection).
 * ?format=json → portable rubric definition (RubricExport) for POST /api/rubrics/import.
 * ?format=results → results as JSON: { exportedAt, rubric, criteria (leaves), settings: {hiddenTextPolicy},
 *               documents: [{ id, filename, total, complete, scores: {criterionId: meanScore}, integrity,
 *               screening, hiddenEvidence, flaggedEvidence, findings: DocumentFinding[] }] }.
 * ?format=pdf[&report=summary|detailed][&documentId=] → PDF report (every submission, or only that one).
 *               summary (default): one page per submission × criterion with the judges' scores and the
 *               report model's stored synthesis of their views. detailed: submission → criterion →
 *               judge with every measure, rationale and evidence quote.
 */
export const GET: RequestHandler = ({ params, url }) =>
	respond(async () => {
		const format = url.searchParams.get('format') ?? 'json';
		if (format === 'json') {
			const data = repo.exportRubric(params.id);
			return json(data, {
				headers: {
					'content-disposition': `attachment; filename="${slug(data.rubric.name)}.rubric.json"`
				}
			});
		}
		if (format !== 'csv' && format !== 'results' && format !== 'pdf')
			throw new HttpError(400, 'format must be csv, json, results or pdf');

		const m = buildMatrix(params.id);

		if (format === 'pdf') {
			const documentId = url.searchParams.get('documentId') || undefined;
			const kind = url.searchParams.get('report') ?? 'summary';
			if (kind !== 'summary' && kind !== 'detailed')
				throw new HttpError(400, 'report must be summary or detailed');
			const detailed = kind === 'detailed';
			const report = buildReport(params.id, { documentId, matrix: m, withSummaries: !detailed });
			const pdf = detailed ? await renderReportPdf(report) : await renderSummaryReportPdf(report);
			const suffix = detailed ? 'detailed-report' : 'summary';
			const name = documentId
				? `${slug(m.rubric.name)}-${slug(report.submissions[0].filename)}-${suffix}.pdf`
				: `${slug(m.rubric.name)}-${suffix}.pdf`;
			return new Response(new Uint8Array(pdf), {
				headers: {
					'content-type': 'application/pdf',
					'content-disposition': `attachment; filename="${name}"`
				}
			});
		}

		const byId = new Map(m.criteria.map((c) => [c.id, c]));
		const path = (c: Criterion) => criterionPath(c, byId);
		const leaves = leafCriteria(m.criteria);
		const cells = new Map(m.cells.map((c) => [`${c.documentId}|${c.criterionId}`, c]));
		const totals = new Map(m.summaries.map((s) => [s.documentId, s]));
		const settings = repo.getSettings().integrity;

		if (format === 'results') {
			return json(
				{
					exportedAt: new Date().toISOString(),
					rubric: { id: m.rubric.id, name: m.rubric.name, version: m.rubric.version },
					criteria: leaves.map((c) => ({
						id: c.id,
						path: path(c),
						scaleMin: c.scaleMin,
						scaleMax: c.scaleMax
					})),
					settings: { hiddenTextPolicy: settings.hiddenTextPolicy },
					documents: m.documents.map((d) => {
						const s = totals.get(d.id);
						return {
							id: d.id,
							filename: d.filename,
							total: s?.total ?? null,
							complete: s?.complete ?? false,
							scores: Object.fromEntries(
								leaves.map((c) => [c.id, cells.get(`${d.id}|${c.id}`)?.meanScore ?? null])
							),
							integrity: d.integrity,
							screening: d.screening,
							hiddenEvidence: s?.hiddenEvidence ?? 0,
							flaggedEvidence: s?.flaggedEvidence ?? 0,
							findings: listFindings(d.id, { minConfidence: settings.screening.minConfidence })
						};
					})
				},
				{
					headers: {
						'content-disposition': `attachment; filename="${slug(m.rubric.name)}-results.json"`
					}
				}
			);
		}

		const header = [
			'Document',
			...leaves.map((c) => `${path(c)} (${c.scaleMin}-${c.scaleMax})`),
			'Total (0-100)',
			'Complete',
			'Integrity'
		];
		const lines = [csvLine(header)];
		for (const d of m.documents) {
			const s = totals.get(d.id);
			lines.push(
				csvLine([
					d.filename,
					...leaves.map((c) => round(cells.get(`${d.id}|${c.id}`)?.meanScore ?? null)),
					round(s?.total ?? null, 1),
					s?.complete ? 'yes' : 'no',
					integritySummary(d, s)
				])
			);
		}
		return new Response('﻿' + lines.join('\r\n') + '\r\n', {
			headers: {
				'content-type': 'text/csv; charset=utf-8',
				'content-disposition': `attachment; filename="${slug(m.rubric.name)}-results.csv"`
			}
		});
	});
