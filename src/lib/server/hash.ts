import { createHash } from 'node:crypto';
import type { Criterion, JudgeConfig, Measure, Rubric } from '#lib/types';

/** Deterministic JSON: object keys sorted recursively; undefined properties dropped. */
export function stableStringify(value: unknown): string {
	if (value === null || typeof value !== 'object') return JSON.stringify(value ?? null);
	if (Array.isArray(value)) return '[' + value.map((v) => stableStringify(v)).join(',') + ']';
	const obj = value as Record<string, unknown>;
	const keys = Object.keys(obj)
		.filter((k) => obj[k] !== undefined)
		.sort();
	return '{' + keys.map((k) => JSON.stringify(k) + ':' + stableStringify(obj[k])).join(',') + '}';
}

export function sha256(input: string | Uint8Array): string {
	return createHash('sha256').update(input).digest('hex');
}

/**
 * A submission's content hash (EvalDocument.contentHash): sha256 over its files' sha256s in file order,
 * joined with '\n' (migration v10 holds a frozen copy of this formula). When the judge-facing text
 * differs from the raw extracted text (hidden text excluded/annotated under the hidden-text policy,
 * screening-flagged passages wrapped, invisible characters removed), `judgeTextDigest` is that text's
 * digest and is folded in — so a policy change or new screening flags outdate exactly the affected
 * submissions, while a submission whose judge text equals its raw text keeps the v10 hash (its existing
 * grades, made on the raw text, stay current).
 */
export function documentContentHash(fileShas: string[], judgeTextDigest?: string | null): string {
	const base = sha256(fileShas.join('\n'));
	return judgeTextDigest ? sha256(`${base}\njudge:${judgeTextDigest}`) : base;
}

// Assumption ids/sources/timestamps are bookkeeping; only the text affects grading.
const assumptionTexts = (as: { text: string }[]) => as.map((a) => a.text);

function authoredPayload(c: Criterion) {
	return {
		title: c.title,
		description: c.description,
		scaleMin: c.scaleMin,
		scaleMax: c.scaleMax,
		levels: c.levels.map((l) => ({ score: l.score, label: l.label, descriptor: l.descriptor })),
		assumptions: assumptionTexts(c.assumptions)
	};
}

function measurePayload(m: Omit<Measure, 'id'> & { id?: string }) {
	return {
		question: m.question,
		kind: m.kind,
		anchors: m.anchors.map((a) => ({ value: a.value, descriptor: a.descriptor })),
		maxValue: m.maxValue,
		weight: m.weight,
		evidenceGuidance: m.evidenceGuidance
	};
}

/**
 * Hash of everything that affects grading of one criterion: authored fields, criterion assumptions,
 * compiled measures (incl. ids, which are content-derived), rubric context and rubric assumptions.
 * weight/order/parentId are excluded: they change aggregation, not per-criterion grading.
 */
export function criterionHash(c: Criterion, r: Rubric): string {
	return sha256(
		stableStringify({
			...authoredPayload(c),
			measures: c.measures.map((m) => ({ id: m.id, ...measurePayload(m) })),
			rubricContext: r.context,
			rubricAssumptions: assumptionTexts(r.assumptions)
		})
	);
}

/** Hash of the criterion's authored fields only (no measures, no rubric). Used to detect stale measures. */
export function authoredHash(c: Criterion): string {
	return sha256(stableStringify(authoredPayload(c)));
}

/** Content-derived measure id: identical measure content at the same position → identical id. */
export function measureId(m: Omit<Measure, 'id'>, index: number): string {
	return `m${index + 1}-${sha256(stableStringify(measurePayload(m))).slice(0, 8)}`;
}

/**
 * Hash of everything about a judge that affects its grades: provider kind, model, temperature and the
 * persona's role/stance/focus/instructions. NOT presetId (informational), label, enabled,
 * maxConcurrency, baseUrl or key. A done grade whose judgeHash differs is stale for that judge.
 */
export function judgeConfigHash(
	j: Pick<JudgeConfig, 'provider' | 'model' | 'temperature' | 'persona'>
): string {
	return sha256(
		stableStringify({
			provider: j.provider,
			model: j.model,
			temperature: j.temperature,
			persona: {
				role: j.persona.role,
				stance: j.persona.stance,
				focus: j.persona.focus,
				instructions: j.persona.instructions
			}
		})
	);
}
