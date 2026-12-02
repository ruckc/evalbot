import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import type { Criterion } from '#lib/types';
import * as repo from '#lib/server/repo';
import { HttpError, respond } from '#lib/server/http';
import { buildMatrix, leafCriteria } from '#lib/server/scoring';

const csvCell = (v: string | number | null | undefined) => {
	const s = v == null ? '' : String(v);
	return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const round = (n: number | null, d = 3) =>
	n == null ? '' : String(Math.round(n * 10 ** d) / 10 ** d);

function slug(name: string) {
	return name.replace(/[^\w.-]+/g, '_').slice(0, 80) || 'rubric';
}

/**
 * ?format=csv  → results matrix: one row per document, one column per leaf criterion (mean score across
 *               judges on the criterion's scale), then Total (0..100) and Complete.
 * ?format=json → portable rubric definition (RubricExport) for POST /api/rubrics/import.
 */
export const GET: RequestHandler = ({ params, url }) =>
	respond(() => {
		const format = url.searchParams.get('format') ?? 'json';
		if (format === 'json') {
			const data = repo.exportRubric(params.id);
			return json(data, {
				headers: {
					'content-disposition': `attachment; filename="${slug(data.rubric.name)}.rubric.json"`
				}
			});
		}
		if (format !== 'csv') throw new HttpError(400, 'format must be csv or json');

		const m = buildMatrix(params.id);
		const byId = new Map(m.criteria.map((c) => [c.id, c]));
		const path = (c: Criterion) => {
			const parts = [c.title];
			for (
				let p = c.parentId ? byId.get(c.parentId) : undefined;
				p;
				p = p.parentId ? byId.get(p.parentId) : undefined
			)
				parts.unshift(p.title);
			return parts.join(' > ');
		};
		const leaves = leafCriteria(m.criteria);
		const cells = new Map(m.cells.map((c) => [`${c.documentId}|${c.criterionId}`, c]));
		const totals = new Map(m.summaries.map((s) => [s.documentId, s]));
		const header = [
			'Document',
			...leaves.map((c) => `${path(c)} (${c.scaleMin}-${c.scaleMax})`),
			'Total (0-100)',
			'Complete'
		];
		const lines = [header.map(csvCell).join(',')];
		for (const d of m.documents) {
			const s = totals.get(d.id);
			lines.push(
				[
					d.filename,
					...leaves.map((c) => round(cells.get(`${d.id}|${c.id}`)?.meanScore ?? null)),
					round(s?.total ?? null, 1),
					s?.complete ? 'yes' : 'no'
				]
					.map(csvCell)
					.join(',')
			);
		}
		return new Response('﻿' + lines.join('\r\n') + '\r\n', {
			headers: {
				'content-type': 'text/csv; charset=utf-8',
				'content-disposition': `attachment; filename="${slug(m.rubric.name)}-results.csv"`
			}
		});
	});
