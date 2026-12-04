import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { LiveEvent } from '#lib/types';
import { closeDb } from './db';
import * as repo from './repo';
import { DEFAULT_PERSONA, presetPersona } from '#lib/personas';
import { subscribe } from './events';
import { DEFAULT_ASSISTANT } from '#lib/assistant';

let dir: string;
beforeAll(() => {
	dir = mkdtempSync(join(tmpdir(), 'evalbot-test-'));
	process.env.EVALBOT_DATA_DIR = dir;
	closeDb();
});
afterAll(() => {
	closeDb();
	rmSync(dir, { recursive: true, force: true });
});

const m = {
	question: 'Q?',
	kind: 'boolean' as const,
	anchors: [],
	maxValue: 1,
	weight: 1,
	evidenceGuidance: 'cite'
};

describe('applyEdits', () => {
	it('adds criteria with defaults, compiles, marks stale, removes subtrees and grades', () => {
		const r = repo.createRubric({ name: 'R' });
		const events: LiveEvent[] = [];
		const off = subscribe(r.id, (e) => events.push(e));

		const res1 = repo.applyEdits(r.id, [{ op: 'add_criterion', criterion: { title: 'Section' } }], {
			summary: 'add',
			source: 'editor'
		});
		const sec = res1.criteria[0];
		expect(sec.levels.map((l) => l.label)).toEqual([
			'Unacceptable',
			'Marginal',
			'Acceptable',
			'Good',
			'Outstanding'
		]);
		expect(sec.compileStatus).toBe('uncompiled');
		expect(res1.rubric.version).toBe(2);
		expect(res1.affectedCriterionIds).toEqual([sec.id]);

		const res2 = repo.applyEdits(
			r.id,
			[{ op: 'add_criterion', criterion: { title: 'Leaf', parentId: sec.id } }],
			{
				summary: 'add leaf',
				source: 'editor'
			}
		);
		const leaf = res2.criteria.find((c) => c.title === 'Leaf')!;

		const res3 = repo.applyEdits(
			r.id,
			[{ op: 'set_measures', criterionId: leaf.id, measures: [m] }],
			{
				summary: 'compile',
				source: 'compile'
			}
		);
		const compiled = res3.criteria.find((c) => c.id === leaf.id)!;
		expect(compiled.compileStatus).toBe('compiled');
		expect(compiled.measures[0].id).toMatch(/^m1-/);
		expect(res3.affectedCriterionIds).toEqual([leaf.id]);

		// weight change: no hash change, status stays compiled
		const res4 = repo.applyEdits(
			r.id,
			[{ op: 'update_criterion', criterionId: leaf.id, patch: { weight: 3 } }],
			{
				summary: 'w',
				source: 'editor'
			}
		);
		expect(res4.affectedCriterionIds).toEqual([]);
		expect(res4.criteria.find((c) => c.id === leaf.id)!.compileStatus).toBe('compiled');

		// authored change → stale
		const res5 = repo.applyEdits(
			r.id,
			[{ op: 'add_criterion_assumption', criterionId: leaf.id, text: 'Assume X' }],
			{ summary: 'a', source: 'chat' }
		);
		const stale = res5.criteria.find((c) => c.id === leaf.id)!;
		expect(stale.compileStatus).toBe('stale');
		expect(stale.assumptions[0].source).toBe('chat');

		// rubric context change affects every criterion hash but not compile status
		const res6 = repo.applyEdits(r.id, [{ op: 'update_rubric', patch: { context: 'new ctx' } }], {
			summary: 'ctx',
			source: 'editor'
		});
		expect(new Set(res6.affectedCriterionIds)).toEqual(new Set([sec.id, leaf.id]));

		// renaming is recorded in history but does not bump the version or affect criteria
		const resRename = repo.applyEdits(r.id, [{ op: 'update_rubric', patch: { name: 'Renamed' } }], {
			summary: 'Rename rubric',
			source: 'editor'
		});
		expect(resRename.rubric.name).toBe('Renamed');
		expect(resRename.rubric.version).toBe(res6.rubric.version);
		expect(resRename.affectedCriterionIds).toEqual([]);
		expect(repo.listChanges(r.id).some((c) => c.summary === 'Rename rubric')).toBe(true);

		// grades + removal
		const prov = repo.createProvider({
			label: 'A',
			kind: 'anthropic',
			apiKey: 'k',
			exposedModels: ['x']
		});
		const j = repo.createJudge({ label: 'J', providerId: prov.id, model: 'x' });
		const d = repo.createDocument({ rubricId: r.id, filename: 'a.pdf', sizeBytes: 1, sha256: 's' });
		const t = new Date().toISOString();
		repo.upsertGrade({
			id: 'g1',
			rubricId: r.id,
			documentId: d.id,
			criterionId: leaf.id,
			judgeId: j.id,
			criterionHash: 'h',
			judgeHash: j.configHash,
			documentHash: d.contentHash,
			rubricVersion: 1,
			status: 'queued',
			measureResults: [],
			score: null,
			normalized: null,
			confidence: null,
			summary: '',
			error: null,
			durationMs: null,
			createdAt: t,
			updatedAt: t
		});
		repo.upsertGrade({
			...repo.getGrade(d.id, leaf.id, j.id)!,
			id: 'g2',
			status: 'done',
			score: 2,
			normalized: 0.5
		});
		expect(repo.listGrades(r.id)).toHaveLength(1);
		expect(repo.getGrade(d.id, leaf.id, j.id)!.id).toBe('g2');

		const res7 = repo.applyEdits(r.id, [{ op: 'remove_criterion', criterionId: sec.id }], {
			summary: 'rm',
			source: 'editor'
		});
		expect(res7.criteria).toHaveLength(0);
		expect(repo.listGrades(r.id)).toHaveLength(0);
		expect(repo.listChanges(r.id)[0].version).toBe(res7.rubric.version);

		expect(events.some((e) => e.type === 'rubric')).toBe(true);
		expect(events.some((e) => e.type === 'criterion')).toBe(true);
		off();
		expect(repo.toPublicJudge(j)).not.toHaveProperty('apiKey');
	});

	it('is transactional: a failing edit rolls back the whole batch', () => {
		const r = repo.createRubric({ name: 'T' });
		expect(() =>
			repo.applyEdits(
				r.id,
				[
					{ op: 'add_criterion', criterion: { title: 'ok' } },
					{ op: 'remove_criterion', criterionId: 'nope' }
				],
				{ summary: 'x', source: 'editor' }
			)
		).toThrow(repo.RepoError);
		expect(repo.listCriteria(r.id)).toHaveLength(0);
		expect(repo.getRubric(r.id)!.version).toBe(1);
	});

	it('round-trips export → import', () => {
		const r = repo.createRubric({ name: 'X', context: 'c' });
		const { criteria } = repo.applyEdits(
			r.id,
			[{ op: 'add_criterion', criterion: { title: 'S' } }],
			{
				summary: 's',
				source: 'editor'
			}
		);
		repo.applyEdits(
			r.id,
			[
				{ op: 'add_criterion', criterion: { title: 'L', parentId: criteria[0].id } },
				{ op: 'add_rubric_assumption', text: 'A' }
			],
			{ summary: 's', source: 'editor' }
		);
		const leaf = repo.listCriteria(r.id).find((c) => c.title === 'L')!;
		repo.applyEdits(r.id, [{ op: 'set_measures', criterionId: leaf.id, measures: [m] }], {
			summary: 'c',
			source: 'compile'
		});
		const exp = repo.exportRubric(r.id);
		const imp = repo.importRubric(JSON.parse(JSON.stringify(exp)) as typeof exp);
		expect(imp.rubric.id).not.toBe(r.id);
		expect(imp.rubric.assumptions.map((a) => a.text)).toEqual(['A']);
		const iLeaf = imp.criteria.find((c) => c.title === 'L')!;
		const iSec = imp.criteria.find((c) => c.title === 'S')!;
		expect(iLeaf.parentId).toBe(iSec.id);
		expect(iLeaf.compileStatus).toBe('compiled');
		expect(iLeaf.hash).toBe(repo.getCriterion(leaf.id)!.hash);
	});
});

describe('providers & judges', () => {
	it('creates providers, validates judges against exposed models, denormalizes provider fields', () => {
		expect(() => repo.createProvider({ label: 'L', kind: 'openai-compatible' })).toThrow(/baseUrl/);
		const p = repo.createProvider({
			label: 'Local',
			kind: 'openai-compatible',
			baseUrl: 'http://localhost:11434/v1'
		});
		expect(p.status).toBe('unknown');
		expect(p.exposedModels).toEqual([]);

		// not exposed yet → 400
		expect(() => repo.createJudge({ label: 'J', providerId: p.id, model: 'm1' })).toThrow(
			/not exposed/
		);
		expect(() => repo.createJudge({ label: 'J', providerId: 'nope', model: 'm1' })).toThrow(
			/provider/
		);

		const models = [
			{ id: 'm1', displayName: null, contextWindow: 8192 },
			{ id: 'm2', displayName: 'M2', contextWindow: null }
		];
		const connected = repo.setProviderModels(p.id, models, 'connected', null);
		expect(connected.availableModels).toEqual(models);
		expect(connected.exposedModels).toEqual([]); // never auto-exposed
		expect(connected.modelsFetchedAt).not.toBeNull();
		const errored = repo.setProviderModels(p.id, null, 'error', 'boom');
		expect(errored.availableModels).toEqual(models); // kept on error
		expect(errored.lastError).toBe('boom');

		repo.updateProvider(p.id, { exposedModels: ['m1', 'm2', 'm1'] });
		expect(repo.getProvider(p.id)!.exposedModels).toEqual(['m1', 'm2']);

		const j = repo.createJudge({ label: 'Granite', providerId: p.id, model: 'm1' });
		expect(j.provider).toBe('openai-compatible');
		expect(j.baseUrl).toBe('http://localhost:11434/v1');
		expect(repo.getProvider(p.id)!.maxConcurrency).toBe(1); // local default
		expect(repo.updateProvider(p.id, { maxConcurrency: 3 }).maxConcurrency).toBe(3);
		expect(repo.getProvider(p.id)!.maxConcurrency).toBe(3);
		expect(repo.toPublicProvider(repo.getProvider(p.id)!).maxConcurrency).toBe(3);
		expect(repo.listJudges().find((x) => x.id === j.id)?.providerId).toBe(p.id);

		// key on the provider flows into the judge at read time
		repo.updateProvider(p.id, { apiKey: 'sekret' });
		expect(repo.getJudge(j.id)!.apiKey).toBe('sekret');
		const pub = repo.toPublicJudge(repo.getJudge(j.id)!);
		expect(pub).not.toHaveProperty('apiKey');
		expect(pub.providerLabel).toBe('Local');
		expect(pub.hasApiKey).toBe(true);
		const pp = repo.toPublicProvider(repo.getProvider(p.id)!);
		expect(pp).not.toHaveProperty('apiKey');
		expect(pp.judgeCount).toBe(1);
		expect(pp.hasApiKey).toBe(true);
		repo.updateProvider(p.id, { apiKey: null });
		expect(repo.getJudge(j.id)!.apiKey).toBeNull();

		// updateJudge validation
		expect(() => repo.updateJudge(j.id, { model: 'zzz' })).toThrow(/not exposed/);
		expect(repo.updateJudge(j.id, { model: 'm2', enabled: false }).model).toBe('m2');
		expect(repo.updateJudge(j.id, { label: 'G2' }).label).toBe('G2');

		// un-exposing a used model → 409 naming the judge
		let err: unknown;
		try {
			repo.updateProvider(p.id, { exposedModels: ['m1'] });
		} catch (e) {
			err = e;
		}
		expect(err).toBeInstanceOf(repo.RepoError);
		expect((err as repo.RepoError).status).toBe(409);
		expect((err as Error).message).toMatch(/"m2".*"G2"/);
		expect(repo.updateProvider(p.id, { exposedModels: ['m2'] }).exposedModels).toEqual(['m2']);

		// kind change blocked while judges exist
		expect(() => repo.updateProvider(p.id, { kind: 'openai' })).toThrow(/kind/);

		// delete blocked while judges exist
		try {
			repo.deleteProvider(p.id);
			throw new Error('expected failure');
		} catch (e) {
			expect((e as repo.RepoError).status).toBe(409);
			expect((e as Error).message).toMatch(/"G2"/);
		}
		repo.deleteJudge(j.id);
		expect(repo.updateProvider(p.id, { kind: 'openai', baseUrl: null }).kind).toBe('openai');
		repo.deleteProvider(p.id);
		expect(repo.getProvider(p.id)).toBeUndefined();
	});
});

describe('assistant settings', () => {
	const expectRepoError = (fn: () => unknown, status: number, re: RegExp) => {
		let err: unknown;
		try {
			fn();
		} catch (e) {
			err = e;
		}
		expect(err).toBeInstanceOf(repo.RepoError);
		expect((err as repo.RepoError).status).toBe(status);
		expect((err as Error).message).toMatch(re);
	};

	it('defaults, merges, validates and guards the assistant provider/model', () => {
		expect(repo.getSettings().assistant).toEqual(DEFAULT_ASSISTANT);
		const p = repo.createProvider({
			label: 'Ollama',
			kind: 'openai-compatible',
			baseUrl: 'http://localhost:11434/v1',
			exposedModels: ['a', 'b']
		});
		const q = repo.createProvider({ label: 'Other', kind: 'openai', exposedModels: ['b'] });

		expectRepoError(
			() => repo.updateSettings({ assistant: { providerId: 'ghost', model: 'a' } }),
			400,
			/provider/
		);
		expectRepoError(
			() => repo.updateSettings({ assistant: { providerId: p.id, model: 'zzz' } }),
			400,
			/"zzz" is not exposed by provider "Ollama"/
		);
		expectRepoError(() => repo.updateSettings({ assistant: { temperature: 2 } }), 400, /0 and 1/);
		expectRepoError(
			() => repo.updateSettings({ assistant: { systemPrompt: 'x'.repeat(20_001) } }),
			400,
			/too long/
		);

		let s = repo.updateSettings({ assistant: { providerId: p.id, model: 'a', temperature: 0.7 } });
		expect(s.assistant).toMatchObject({ providerId: p.id, model: 'a', temperature: 0.7 });
		expect(s.assistant.systemPrompt).toBe(DEFAULT_ASSISTANT.systemPrompt);
		s = repo.updateSettings({ assistant: { systemPrompt: 'Be terse.', promptPresetId: null } });
		expect(s.assistant).toMatchObject({
			model: 'a',
			systemPrompt: 'Be terse.',
			promptPresetId: null
		});
		expect(repo.getSettings()).toEqual(s);
		expect(repo.getSettings()).not.toHaveProperty('assistantJudgeId');

		// guards: un-expose / delete / kind change
		expectRepoError(
			() => repo.updateProvider(p.id, { exposedModels: ['b'] }),
			409,
			/"a" \(used by the assistant \(Settings → Assistant\)\)/
		);
		expectRepoError(
			() => repo.deleteProvider(p.id),
			409,
			/used by the assistant \(Settings → Assistant\)/
		);
		expectRepoError(() => repo.updateProvider(p.id, { kind: 'openai' }), 400, /assistant/);
		expect(repo.updateProvider(p.id, { exposedModels: ['a'] }).exposedModels).toEqual(['a']);

		// switching provider without a model drops a model the new provider doesn't expose
		expect(repo.updateSettings({ assistant: { providerId: q.id } }).assistant.model).toBeNull();
		expect(repo.updateSettings({ assistant: { model: 'b' } }).assistant.model).toBe('b');
		repo.deleteProvider(p.id); // no longer used
		// providerId: null clears provider + model
		s = repo.updateSettings({ assistant: { providerId: null } });
		expect(s.assistant).toMatchObject({ providerId: null, model: null, systemPrompt: 'Be terse.' });
		repo.deleteProvider(q.id);
	});

	it('deleting a judge does not touch the assistant', () => {
		const p = repo.createProvider({ label: 'P', kind: 'openai', exposedModels: ['m'] });
		const j = repo.createJudge({ label: 'J', providerId: p.id, model: 'm' });
		repo.updateSettings({ assistant: { providerId: p.id, model: 'm' } });
		repo.deleteJudge(j.id);
		expect(repo.getSettings().assistant).toMatchObject({ providerId: p.id, model: 'm' });
		repo.updateSettings({ assistant: { providerId: null } });
		repo.deleteProvider(p.id);
	});
});

describe('judge personas', () => {
	it('stores personas, hashes grading-relevant config, duplicates and counts stale grades', () => {
		const p = repo.createProvider({
			label: 'Cloud',
			kind: 'anthropic',
			apiKey: 'k',
			exposedModels: ['x', 'y']
		});
		expect(p.maxConcurrency).toBe(4); // hosted default
		const a = repo.createJudge({ label: 'A', providerId: p.id, model: 'x' });
		expect(a.persona).toEqual(DEFAULT_PERSONA);
		const strict = repo.createJudge({
			label: 'CO',
			providerId: p.id,
			model: 'x',
			persona: presetPersona('compliance-reviewer')
		});
		expect(strict.persona.stance).toBe('strict');
		expect(strict.configHash).not.toBe(a.configHash); // same model, different persona
		expect(repo.toPublicJudge(strict).persona.presetId).toBe('compliance-reviewer');

		// hash ignores label/enabled/presetId; tracks model/temperature/persona text
		const h0 = repo.getJudge(a.id)!.configHash;
		expect(repo.updateJudge(a.id, { label: 'A2', enabled: false }).configHash).toBe(h0);
		expect(
			repo.updateJudge(a.id, { persona: { ...DEFAULT_PERSONA, presetId: null } }).configHash
		).toBe(h0);
		expect(repo.updateJudge(a.id, { temperature: 0.3 }).configHash).not.toBe(h0);
		repo.updateJudge(a.id, { temperature: 0 });
		expect(repo.getJudge(a.id)!.configHash).toBe(h0);
		expect(repo.updateJudge(a.id, { model: 'y' }).configHash).not.toBe(h0);
		repo.updateJudge(a.id, { model: 'x' });

		// batching and the output cap are stored but don't make grades stale; null clears the cap
		expect(repo.getJudge(a.id)).toMatchObject({ batchCriteria: false, maxOutputTokens: null });
		const tuned = repo.updateJudge(a.id, { batchCriteria: true, maxOutputTokens: 40000 });
		expect(tuned).toMatchObject({ batchCriteria: true, maxOutputTokens: 40000, configHash: h0 });
		expect(repo.updateJudge(a.id, { label: 'A3' }).maxOutputTokens).toBe(40000);
		expect(repo.updateJudge(a.id, { maxOutputTokens: null }).maxOutputTokens).toBeNull();
		expect(repo.duplicateJudge(a.id).batchCriteria).toBe(true);
		repo.updateJudge(a.id, { batchCriteria: false });

		const dup = repo.duplicateJudge(strict.id);
		expect(dup.id).not.toBe(strict.id);
		expect(dup.label).toBe('CO (copy)');
		expect(dup.enabled).toBe(true);
		expect(dup.persona).toEqual(strict.persona);
		expect(dup.configHash).toBe(strict.configHash);
		expect(() => repo.duplicateJudge('nope')).toThrow(/not found/);

		// stale count: done grades whose judgeHash differs from the current configHash
		const r = repo.createRubric({ name: 'P' });
		const res = repo.applyEdits(r.id, [{ op: 'add_criterion', criterion: { title: 'L' } }], {
			summary: 'add',
			source: 'editor'
		});
		const c = res.criteria[0];
		const d = repo.createDocument({ rubricId: r.id, filename: 'a.pdf', sizeBytes: 1, sha256: 's' });
		const t = new Date().toISOString();
		const g = (judgeId: string, judgeHash: string, status: 'done' | 'error' = 'done') =>
			repo.upsertGrade({
				id: `g-${judgeId}`,
				rubricId: r.id,
				documentId: d.id,
				criterionId: c.id,
				judgeId,
				criterionHash: c.hash,
				judgeHash,
				documentHash: d.contentHash,
				rubricVersion: 1,
				status,
				measureResults: [],
				score: 1,
				normalized: 0.25,
				confidence: 1,
				summary: '',
				error: null,
				durationMs: 1,
				createdAt: t,
				updatedAt: t
			});
		g(strict.id, strict.configHash);
		g(dup.id, dup.configHash);
		expect(repo.getGrade(d.id, c.id, strict.id)!.judgeHash).toBe(strict.configHash);
		expect(repo.countJudgeStaleGrades(strict.id)).toBe(0);
		repo.updateJudge(strict.id, { persona: { ...strict.persona, focus: 'pricing' } });
		expect(repo.countJudgeStaleGrades(strict.id)).toBe(1);
		expect(repo.countJudgeStaleGrades(dup.id)).toBe(0);
		// restoring the persona makes the grade fresh again
		repo.updateJudge(strict.id, { persona: strict.persona });
		expect(repo.countJudgeStaleGrades(strict.id)).toBe(0);
	});
});
