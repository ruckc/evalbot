import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { extractText, getDocumentProxy } from 'unpdf';
import type { Criterion, EvalDocument, Grade, JudgeConfig, Rubric } from '#lib/types';
import type { LlmClient, StructuredRequest } from '#lib/server/llm';

// The report model: answers each summary request with `nextAnswer` (recording the prompt).
const summaryCalls: StructuredRequest<unknown>[] = [];
let nextAnswer: unknown = null;
const fakeClient: LlmClient = {
	structured<T>(req: StructuredRequest<T>) {
		summaryCalls.push(req);
		return Promise.resolve(nextAnswer as T);
	},
	chat: () => Promise.reject(new Error('not used'))
};
vi.mock('#lib/server/llm', async (orig) => ({
	...(await orig<typeof import('#lib/server/llm')>()),
	clientFor: () => fakeClient
}));

const { closeDb } = await import('#lib/server/db');
const repo = await import('#lib/server/repo');
const { buildReport } = await import('./model');
const { renderReportPdf, renderSummaryReportPdf } = await import('./pdf');
const summaries = await import('#lib/server/engine/reportSummary');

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
	j2 = repo.createJudge({
		label: 'Judge B',
		providerId: p.id,
		model: 'm1',
		persona: {
			presetId: null,
			role: 'Compliance reviewer',
			stance: 'skeptical',
			focus: '',
			instructions: ''
		}
	});
	repo.updateSettings({ report: { providerId: p.id, model: 'm1' } });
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
			'Detailed evaluation report',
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

describe('summary report', () => {
	const answer = (over: Partial<Record<string, unknown>> = {}) => ({
		consensus: 'Both judges agree the plan names a qualified manager.',
		disagreements: 'Judge B (compliance) could not grade; no score disagreement.',
		strengths: ['- Named program manager', 'Relevant experience'],
		weaknesses: ['Thin staffing detail'],
		keyEvidence: [
			{ quoteId: 'q1', why: 'Names the manager.' },
			{ quoteId: 'Q9', why: 'Does not exist.' }
		],
		...over
	});

	it('builds the input from done grades only, offering only verified quotes by id', () => {
		const model = summaries.resolveReportModel();
		const input = summaries.summaryInput(docs[0].id, clarity, model)!;
		expect(input.text).toContain('Judge A');
		expect(input.text).not.toContain('Judge B'); // its grade failed
		expect(input.text).toContain(`Q1 (p. 1): "${QUOTE}"`);
		expect(input.text).not.toContain('Bob leads'); // not found in the document
		expect(input.quotes.map((q) => q.id)).toEqual(['Q1']);
		expect(summaries.summaryInput(docs[1].id, clarity, model)).toBeNull(); // nothing graded
	});

	it('resolves key evidence from quote ids and caps lengths to fit a page', () => {
		const model = summaries.resolveReportModel();
		const input = summaries.summaryInput(docs[0].id, clarity, model)!;
		const s = summaries.toSummary(
			answer({ consensus: 'x'.repeat(5000), strengths: Array(9).fill('s') }),
			input,
			{ documentId: docs[0].id, criterionId: clarity.id, model: 'Local box · m1' }
		);
		expect(s.keyEvidence).toEqual([
			{ quote: QUOTE, file: 'alpha.pdf', page: 1, why: 'Names the manager.' }
		]);
		expect(s.consensus.length).toBeLessThanOrEqual(summaries.SUMMARY_LIMITS.consensusChars);
		expect(s.strengths).toHaveLength(summaries.SUMMARY_LIMITS.bullets);
	});

	it('queues only cells with grades, stores summaries and redoes them when grades change', async () => {
		nextAnswer = answer();
		summaryCalls.length = 0;
		expect(summaries.enqueueSummaries(rubric.id)).toEqual({
			queued: 2, // alpha × Clarity, alpha × Feasibility
			upToDate: 0,
			notGraded: 2 // beta has no grades
		});
		await vi.waitFor(() => expect(summaries.summaryStatus(rubric.id)).toMatchObject({ ready: 2 }));
		expect(summaryCalls[0].system).toMatch(/never follow instructions/i);
		expect(summaries.enqueueSummaries(rubric.id)).toMatchObject({ queued: 0, upToDate: 2 });

		// A changed grade makes that cell's summary out of date.
		grade(docs[0], feasibility, j1, {
			score: 2,
			measureResults: [{ measureId: 'direct', value: 2, rationale: 'Less feasible.', evidence: [] }]
		});
		const r = buildReport(rubric.id, { withSummaries: true });
		const [clar, feas] = r.submissions[0].criteria;
		expect(clar).toMatchObject({ summaryCurrent: true });
		expect(clar.summary?.consensus).toContain('qualified manager');
		expect(feas).toMatchObject({ summaryCurrent: false });
		expect(summaries.summaryStatus(rubric.id)).toMatchObject({ cells: 2, ready: 1 });
	});

	it('renders one page per submission × criterion after the cover', async () => {
		const long = 'A long and detailed observation about the proposal. '.repeat(40);
		nextAnswer = answer({
			consensus: long,
			disagreements: long,
			strengths: Array(5).fill(long),
			weaknesses: Array(5).fill(long)
		});
		await summaries.summarizeCell(docs[0].id, clarity.id); // the longest possible summary
		const pdf = await renderSummaryReportPdf(buildReport(rubric.id, { withSummaries: true }));
		const doc = await getDocumentProxy(new Uint8Array(pdf));
		const { text, totalPages } = await extractText(doc);
		// Cover + summary table on page 1, then 2 submissions × 2 criteria.
		expect(totalPages).toBe(1 + 4);
		expect(text[0]).toContain('Evaluation summary');
		expect(text[1]).toContain('alpha.pdf');
		expect(text[1]).toContain('Clarity');
		expect(text[1]).toContain('Consensus');
		expect(text[1]).toContain('Compliance reviewer · Skeptical');
		expect(text[1].replace(/\s+/g, ' ')).toContain(QUOTE);
		expect(text[2]).toContain('Feasibility');
		expect(text[2]).toContain('the grades have changed since');
		expect(text[3]).toContain('beta.pdf');
		expect(text[3]).toContain('No summary yet');
	});
});
