import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { extractText, getDocumentProxy } from 'unpdf';
import type { Criterion, EvalDocument, Grade, JudgeConfig, Rubric } from '#lib/types';

const { closeDb } = await import('#lib/server/db');
const repo = await import('#lib/server/repo');
const { buildReport } = await import('./model');
const { renderReportPdf } = await import('./pdf');

let dir: string;
let rubric: Rubric;
let clarity: Criterion;
let feasibility: Criterion;
let docs: EvalDocument[];
let j1: JudgeConfig;
let j2: JudgeConfig;

// Non-ASCII on purpose: the embedded font must render it (the PDF base-14 fonts can't).
const QUOTE = 'Größe – naïve “résumé” plan, ≥ 15 years';

function makeDoc(name: string): EvalDocument {
	const d = repo.createDocument({
		rubricId: rubric.id,
		filename: name,
		sizeBytes: 1,
		sha256: name
	});
	const f = repo.addDocumentFile({
		documentId: d.id,
		filename: name,
		order: 0,
		sizeBytes: 1,
		sha256: name
	});
	repo.setFilePages(d.id, f.id, [{ page: 1, text: `Text of ${name}. ${QUOTE}` }]);
	repo.updateDocument(d.id, { status: 'ready', pageCount: 1 });
	return repo.getDocument(d.id)!;
}

function grade(doc: EvalDocument, c: Criterion, j: JudgeConfig, over: Partial<Grade> = {}): Grade {
	const t = new Date().toISOString();
	return repo.upsertGrade({
		id: `${doc.id}-${c.id}-${j.id}`,
		rubricId: rubric.id,
		documentId: doc.id,
		criterionId: c.id,
		judgeId: j.id,
		criterionHash: c.hash,
		judgeHash: j.configHash,
		documentHash: doc.contentHash,
		rubricVersion: rubric.version,
		status: 'done',
		measureResults: [],
		score: 3,
		normalized: 0.75,
		confidence: 0.8,
		summary: 'Solid.',
		error: null,
		durationMs: 5,
		createdAt: t,
		updatedAt: t,
		...over
	});
}

beforeAll(() => {
	dir = mkdtempSync(join(tmpdir(), 'evalbot-report-'));
	process.env.EVALBOT_DATA_DIR = dir;
	closeDb();
	const p = repo.createProvider({
		label: 'Local box',
		kind: 'openai-compatible',
		baseUrl: 'http://127.0.0.1:9',
		exposedModels: ['m1'],
		maxConcurrency: 1
	});
	j1 = repo.createJudge({ label: 'Judge A', providerId: p.id, model: 'm1' });
	j2 = repo.createJudge({ label: 'Judge B', providerId: p.id, model: 'm1' });
	rubric = repo.createRubric({ name: 'Rubric One' });
	const [c1, c2] = repo.applyEdits(
		rubric.id,
		[
			{ op: 'add_criterion', criterion: { title: 'Clarity' } },
			{ op: 'add_criterion', criterion: { title: 'Feasibility' } }
		],
		{ summary: 'setup', source: 'editor' }
	).criteria;
	repo.applyEdits(
		rubric.id,
		[
			{
				op: 'set_measures',
				criterionId: c1.id,
				measures: [
					{
						question: 'Is a program manager named?',
						kind: 'boolean',
						anchors: [
							{ value: 0, descriptor: 'No' },
							{ value: 1, descriptor: 'Yes' }
						],
						maxValue: 1,
						weight: 1,
						evidenceGuidance: 'Quote the name.'
					}
				]
			}
		],
		{ summary: 'measures', source: 'editor' }
	);
	clarity = repo.getCriterion(c1.id)!;
	feasibility = repo.getCriterion(c2.id)!;
	docs = [makeDoc('alpha.pdf'), makeDoc('beta.pdf')];
	const m = clarity.measures[0];
	grade(docs[0], clarity, j1, {
		measureResults: [
			{
				measureId: m.id,
				value: 1,
				rationale: 'The plan names a manager.',
				evidence: [
					{ file: 'alpha.pdf', page: 1, quote: QUOTE, verified: true, source: 'visible' },
					{ file: 'alpha.pdf', page: 2, quote: 'Bob leads', verified: false }
				]
			}
		]
	});
	grade(docs[0], clarity, j2, {
		status: 'error',
		score: null,
		normalized: null,
		confidence: null,
		summary: '',
		error: 'No answer within 15 min'
	});
	grade(docs[0], feasibility, j1, {
		measureResults: [{ measureId: 'direct', value: 3, rationale: 'Feasible.', evidence: [] }]
	});
});

afterAll(() => {
	closeDb();
	rmSync(dir, { recursive: true, force: true });
});

describe('report', () => {
	it('organizes grades by submission, then criterion, then judge', () => {
		const r = buildReport(rubric.id);
		expect(r.rubricName).toBe('Rubric One');
		expect(r.submissions.map((s) => s.filename)).toEqual(['alpha.pdf', 'beta.pdf']);
		const [alpha] = r.submissions;
		expect(alpha.criteria.map((c) => c.path)).toEqual(['Clarity', 'Feasibility']);
		const [a, b] = alpha.criteria[0].judges;
		expect(a).toMatchObject({ judgeLabel: 'Judge A', status: 'done', outdated: false });
		expect(a.measures[0]).toMatchObject({
			question: 'Is a program manager named?',
			kind: 'boolean',
			value: 1,
			max: 1
		});
		expect(a.measures[0].evidence.map((e) => e.verified)).toEqual([true, false]);
		expect(b).toMatchObject({ judgeLabel: 'Judge B', status: 'error', measures: [] });
		expect(alpha.criteria[1].judges[0].measures[0]).toMatchObject({
			question: 'Direct score',
			kind: 'direct'
		});
		expect(r.submissions[1].criteria.every((c) => c.judges.length === 0)).toBe(true);
	});

	it('limits the report to one submission, and 404s for one not in the rubric', () => {
		expect(
			buildReport(rubric.id, { documentId: docs[1].id }).submissions.map((s) => s.filename)
		).toEqual(['beta.pdf']);
		expect(() => buildReport(rubric.id, { documentId: 'nope' })).toThrow(/not found/);
	});

	it('renders a PDF whose text follows the report, Unicode included', async () => {
		const pdf = await renderReportPdf(buildReport(rubric.id));
		expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
		const doc = await getDocumentProxy(new Uint8Array(pdf));
		const { text, totalPages } = await extractText(doc, { mergePages: true });
		const flat = text.replace(/\s+/g, ' ');
		expect(totalPages).toBeGreaterThanOrEqual(3); // cover + one page per submission
		for (const s of [
			'Evaluation report',
			'Rubric One',
			'Summary',
			'alpha.pdf',
			'Is a program manager named? — yes',
			'The plan names a manager.',
			QUOTE,
			'not found in the submission',
			'Failed: No answer within 15 min',
			'No grades yet.',
			`Page 1 of ${totalPages}`
		])
			expect(flat).toContain(s);
		// Submission → criterion → judge order, in the submission sections (after the cover/summary).
		const body = flat.slice(flat.indexOf('Integrity: '));
		const at = (s: string) => body.indexOf(s);
		expect(at('Clarity')).toBeGreaterThanOrEqual(0);
		expect(at('Clarity')).toBeLessThan(at('Judge A'));
		expect(at('Judge A')).toBeLessThan(at('Judge B'));
		expect(at('Judge B')).toBeLessThan(at('Feasibility'));
		expect(at('Feasibility')).toBeLessThan(at('beta.pdf'));
	});
});
