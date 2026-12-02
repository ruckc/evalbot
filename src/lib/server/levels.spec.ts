import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Criterion, RubricEdit, ScoreLevel } from '#lib/types';
import { closeDb } from './db';
import * as repo from './repo';
import { DEFAULT_LEVELS, normalizeDefaultLevels } from './levels';
import { validateEditRefs } from './engine/chat';

let dir: string;
beforeAll(() => {
	dir = mkdtempSync(join(tmpdir(), 'evalbot-levels-'));
	process.env.EVALBOT_DATA_DIR = dir;
	closeDb();
});
afterAll(() => {
	closeDb();
	rmSync(dir, { recursive: true, force: true });
});

const FIVE: ScoreLevel[] = [1, 2, 3, 4, 5].map((s) => ({
	score: s,
	label: `L${s}`,
	descriptor: `d${s}`
}));
const CUSTOM: ScoreLevel[] = [
	{ score: 0, label: 'No', descriptor: '' },
	{ score: 10, label: 'Yes', descriptor: '' }
];
const m = {
	question: 'Q?',
	kind: 'boolean' as const,
	anchors: [],
	maxValue: 1,
	weight: 1,
	evidenceGuidance: 'cite'
};

const edit = (rubricId: string, edits: RubricEdit[]) =>
	repo.applyEdits(rubricId, edits, { summary: 's', source: 'editor' });
const byId = (cs: Criterion[], id: string) => cs.find((c) => c.id === id)!;

describe('normalizeDefaultLevels', () => {
	it('sorts by score and trims labels', () => {
		expect(
			normalizeDefaultLevels([
				{ score: 2, label: ' B ', descriptor: '' },
				{ score: 1, label: 'A', descriptor: 'x' }
			])
		).toEqual([
			{ score: 1, label: 'A', descriptor: 'x' },
			{ score: 2, label: 'B', descriptor: '' }
		]);
	});
	it('rejects bad level sets', () => {
		const one = [{ score: 1, label: 'A', descriptor: '' }];
		expect(() => normalizeDefaultLevels(one)).toThrow(/between 2 and 11/);
		const twelve = Array.from({ length: 12 }, (_, i) => ({ score: i, label: 'x', descriptor: '' }));
		expect(() => normalizeDefaultLevels(twelve)).toThrow(/between 2 and 11/);
		expect(() =>
			normalizeDefaultLevels([...one, { score: 1, label: 'B', descriptor: '' }])
		).toThrow(/Duplicate/);
		expect(() =>
			normalizeDefaultLevels([...one, { score: 1.5, label: 'B', descriptor: '' }])
		).toThrow(/whole numbers/);
		expect(() =>
			normalizeDefaultLevels([...one, { score: 2, label: ' ', descriptor: '' }])
		).toThrow(/needs a label/);
	});
});

describe('rubric default levels + inheritance', () => {
	it('createRubric uses the generic defaults, or validated custom ones', () => {
		expect(repo.createRubric({ name: 'G' }).defaultLevels).toEqual(DEFAULT_LEVELS);
		const r = repo.createRubric({ name: 'F', defaultLevels: [...FIVE].reverse() });
		expect(r.defaultLevels).toEqual(FIVE);
		expect(repo.getRubric(r.id)!.defaultLevels).toEqual(FIVE);
		expect(() => repo.createRubric({ name: 'X', defaultLevels: FIVE.slice(0, 1) })).toThrow(
			repo.RepoError
		);
	});

	it('add_criterion inherits without levels/scale and is custom with them', () => {
		const r = repo.createRubric({ name: 'R', defaultLevels: FIVE });
		const res = edit(r.id, [
			{ op: 'add_criterion', criterion: { title: 'Inherit' } },
			{ op: 'add_criterion', criterion: { title: 'Custom', levels: CUSTOM, scaleMax: 10 } },
			{ op: 'add_criterion', criterion: { title: 'Scale only', scaleMin: 0, scaleMax: 2 } }
		]);
		expect(res.createdCriterionIds).toHaveLength(3);
		const [inh, cus, sc] = res.createdCriterionIds.map((id) => byId(res.criteria, id));
		expect(inh.levelsMode).toBe('inherit');
		expect(inh.levels).toEqual(FIVE);
		expect([inh.scaleMin, inh.scaleMax]).toEqual([1, 5]);
		expect(cus.levelsMode).toBe('custom');
		expect(cus.levels).toEqual(CUSTOM);
		expect([cus.scaleMin, cus.scaleMax]).toEqual([0, 10]);
		expect(sc.levelsMode).toBe('custom');
		expect([sc.scaleMin, sc.scaleMax]).toEqual([0, 2]);
	});

	it('changing defaults re-materializes only inheriting criteria and bumps the version', () => {
		const r = repo.createRubric({ name: 'R', defaultLevels: FIVE });
		const res = edit(r.id, [
			{ op: 'add_criterion', criterion: { title: 'A' } },
			{ op: 'add_criterion', criterion: { title: 'B' } },
			{ op: 'add_criterion', criterion: { title: 'C', levels: CUSTOM, scaleMax: 10 } }
		]);
		const [a, b, c] = res.createdCriterionIds;
		// A has (compiled) measures: a defaults change makes them stale.
		edit(r.id, [{ op: 'set_measures', criterionId: a, measures: [m] }]);
		const before = repo.listCriteria(r.id);
		const v = repo.getRubric(r.id)!.version;

		const next = FIVE.map((l) => ({ ...l, descriptor: l.descriptor + '!' })).slice(0, 4);
		const out = edit(r.id, [{ op: 'update_rubric', patch: { defaultLevels: next } }]);
		expect(out.rubric.defaultLevels).toEqual(next);
		expect(out.rubric.version).toBe(v + 1);
		expect(out.affectedCriterionIds.sort()).toEqual([a, b].sort());
		expect(byId(out.criteria, a).levels).toEqual(next);
		expect(byId(out.criteria, a).scaleMax).toBe(4);
		expect(byId(out.criteria, a).compileStatus).toBe('stale');
		expect(byId(out.criteria, b).levels).toEqual(next);
		expect(byId(out.criteria, c)).toEqual(byId(before, c)); // custom: untouched
		// materialized levels are a copy, not shared
		expect(byId(out.criteria, a).levels).not.toBe(out.rubric.defaultLevels);
		expect(out.createdCriterionIds).toEqual([]);

		expect(() =>
			edit(r.id, [{ op: 'update_rubric', patch: { defaultLevels: [next[0], next[0]] } }])
		).toThrow(/Duplicate/);
		expect(repo.getRubric(r.id)!.defaultLevels).toEqual(next); // rolled back
	});

	it('update_criterion mode flips', () => {
		const r = repo.createRubric({ name: 'R', defaultLevels: FIVE });
		const id = edit(r.id, [{ op: 'add_criterion', criterion: { title: 'A' } }])
			.createdCriterionIds[0];

		// editing levels → custom
		let c = byId(
			edit(r.id, [
				{
					op: 'update_criterion',
					criterionId: id,
					patch: { levels: CUSTOM, scaleMin: 0, scaleMax: 10 }
				}
			]).criteria,
			id
		);
		expect(c.levelsMode).toBe('custom');
		expect(c.levels).toEqual(CUSTOM);

		// a defaults change leaves it alone
		c = byId(
			edit(r.id, [{ op: 'update_rubric', patch: { defaultLevels: DEFAULT_LEVELS.slice() } }])
				.criteria,
			id
		);
		expect(c.levels).toEqual(CUSTOM);

		// inherit → defaults re-applied, levels/scale in the same patch ignored
		const res = edit(r.id, [
			{
				op: 'update_criterion',
				criterionId: id,
				patch: { levelsMode: 'inherit', levels: CUSTOM, scaleMax: 99 }
			}
		]);
		c = byId(res.criteria, id);
		expect(c.levelsMode).toBe('inherit');
		expect(c.levels).toEqual(DEFAULT_LEVELS);
		expect([c.scaleMin, c.scaleMax]).toEqual([0, 4]);
		expect(res.affectedCriterionIds).toEqual([id]);

		// custom alone → keeps the levels, stops following defaults; not a grading change
		const flip = edit(r.id, [
			{ op: 'update_criterion', criterionId: id, patch: { levelsMode: 'custom' } }
		]);
		c = byId(flip.criteria, id);
		expect(c.levelsMode).toBe('custom');
		expect(c.levels).toEqual(DEFAULT_LEVELS);
		expect(flip.affectedCriterionIds).toEqual([]);
		c = byId(edit(r.id, [{ op: 'update_rubric', patch: { defaultLevels: FIVE } }]).criteria, id);
		expect(c.levels).toEqual(DEFAULT_LEVELS);

		// scale-only edit on an inheriting criterion → custom
		edit(r.id, [{ op: 'update_criterion', criterionId: id, patch: { levelsMode: 'inherit' } }]);
		c = byId(
			edit(r.id, [{ op: 'update_criterion', criterionId: id, patch: { scaleMax: 6 } }]).criteria,
			id
		);
		expect(c.levelsMode).toBe('custom');
		expect([c.scaleMin, c.scaleMax]).toEqual([1, 6]);
	});
});

describe('clone_criterion', () => {
	it('clones a leaf right after the original with fresh ids and copied content', () => {
		const r = repo.createRubric({ name: 'R' });
		const [a, b, c] = edit(r.id, [
			{ op: 'add_criterion', criterion: { title: 'A' } },
			{ op: 'add_criterion', criterion: { title: 'B', description: 'desc', weight: 3 } },
			{ op: 'add_criterion', criterion: { title: 'C' } }
		]).createdCriterionIds;
		edit(r.id, [
			{ op: 'add_criterion_assumption', criterionId: b, text: 'assume' },
			{ op: 'set_measures', criterionId: b, measures: [m] },
			{ op: 'update_criterion', criterionId: b, patch: { levels: CUSTOM, scaleMax: 10 } }
		]);
		// B's measures are stale now; recompile so they are current
		edit(r.id, [{ op: 'set_measures', criterionId: b, measures: [m] }]);
		const orig = repo.getCriterion(b)!;
		expect(orig.compileStatus).toBe('compiled');
		const v = repo.getRubric(r.id)!.version;

		const res = edit(r.id, [{ op: 'clone_criterion', criterionId: b }]);
		expect(res.rubric.version).toBe(v + 1);
		expect(res.createdCriterionIds).toHaveLength(1);
		const id = res.createdCriterionIds[0];
		expect(res.affectedCriterionIds).toEqual([id]);
		const copy = byId(res.criteria, id);
		expect(copy.id).not.toBe(b);
		expect(copy.title).toBe('B (copy)');
		expect(copy.description).toBe('desc');
		expect(copy.weight).toBe(3);
		expect(copy.levels).toEqual(CUSTOM);
		expect(copy.levelsMode).toBe('custom');
		expect([copy.scaleMin, copy.scaleMax]).toEqual([0, 10]);
		expect(copy.measures).toEqual(orig.measures);
		expect(copy.compileStatus).toBe('compiled');
		expect(copy.assumptions).toHaveLength(1);
		expect(copy.assumptions[0].text).toBe('assume');
		expect(copy.assumptions[0].id).not.toBe(orig.assumptions[0].id);
		const order = [...res.criteria].sort((x, y) => x.order - y.order).map((x) => x.id);
		expect(order).toEqual([a, b, id, c]);
		// the original is untouched (apart from nothing)
		expect(byId(res.criteria, b)).toEqual(orig);

		const named = edit(r.id, [{ op: 'clone_criterion', criterionId: a, title: 'A2' }]);
		expect(byId(named.criteria, named.createdCriterionIds[0]).title).toBe('A2');
		expect(byId(named.criteria, named.createdCriterionIds[0]).levelsMode).toBe('inherit');
		expect(() => edit(r.id, [{ op: 'clone_criterion', criterionId: 'nope' }])).toThrow(/not found/);
	});

	it('clones a section with its subtree, preserving internal order and parent links', () => {
		const r = repo.createRubric({ name: 'R' });
		const [s1, s2] = edit(r.id, [
			{ op: 'add_criterion', criterion: { title: 'S1' } },
			{ op: 'add_criterion', criterion: { title: 'S2' } }
		]).createdCriterionIds;
		const [k1, k2] = edit(r.id, [
			{ op: 'add_criterion', criterion: { title: 'K1', parentId: s1 } },
			{ op: 'add_criterion', criterion: { title: 'K2', parentId: s1 } }
		]).createdCriterionIds;
		const [g] = edit(r.id, [
			{ op: 'add_criterion', criterion: { title: 'G', parentId: k2 } }
		]).createdCriterionIds;

		const res = edit(r.id, [{ op: 'clone_criterion', criterionId: s1 }]);
		const ids = res.createdCriterionIds;
		expect(ids).toHaveLength(4);
		expect(new Set([...ids, s1, s2, k1, k2, g]).size).toBe(9);
		const [root, ...rest] = ids.map((id) => byId(res.criteria, id));
		expect(root.title).toBe('S1 (copy)');
		expect(root.parentId).toBeNull();
		const kids = rest.filter((c) => c.parentId === root.id).sort((x, y) => x.order - y.order);
		expect(kids.map((c) => c.title)).toEqual(['K1', 'K2']);
		const grand = rest.filter((c) => c.parentId === kids[1].id);
		expect(grand.map((c) => c.title)).toEqual(['G']);
		const top = res.criteria
			.filter((c) => c.parentId === null)
			.sort((x, y) => x.order - y.order)
			.map((c) => c.id);
		expect(top).toEqual([s1, root.id, s2]);
		// the original subtree keeps its links
		expect(byId(res.criteria, k1).parentId).toBe(s1);
		expect(byId(res.criteria, g).parentId).toBe(k2);
		expect(res.affectedCriterionIds.sort()).toEqual([...ids].sort());
	});

	it('validateEditRefs checks clone ids and default levels', () => {
		const r = repo.createRubric({ name: 'R' });
		edit(r.id, [{ op: 'add_criterion', criterion: { title: 'A' } }]);
		const errs = validateEditRefs(
			[
				{ op: 'clone_criterion', criterionId: 'missing' },
				{
					op: 'update_rubric',
					patch: { defaultLevels: [{ score: 1, label: 'x', descriptor: '' }] }
				}
			],
			repo.getRubric(r.id)!,
			repo.listCriteria(r.id)
		);
		expect(errs).toHaveLength(2);
		expect(errs[0]).toMatch(/unknown criterionId "missing"/);
		expect(errs[1]).toMatch(/between 2 and 11/);
	});
});

describe('export / import', () => {
	it('round-trips defaultLevels and levelsMode', () => {
		const r = repo.createRubric({ name: 'R', defaultLevels: FIVE });
		edit(r.id, [
			{ op: 'add_criterion', criterion: { title: 'Inherit' } },
			{
				op: 'add_criterion',
				criterion: { title: 'Custom', levels: FIVE, scaleMin: 1, scaleMax: 5 }
			}
		]);
		const exp = repo.exportRubric(r.id);
		expect(exp.rubric.defaultLevels).toEqual(FIVE);
		const imp = repo.importRubric(exp);
		expect(imp.rubric.defaultLevels).toEqual(FIVE);
		const mode = Object.fromEntries(imp.criteria.map((c) => [c.title, c.levelsMode]));
		// an explicit 'custom' survives even though its levels equal the defaults
		expect(mode).toEqual({ Inherit: 'inherit', Custom: 'custom' });
	});

	it('imports a legacy export (no defaultLevels/levelsMode) like the v7 migration', () => {
		const imp = repo.importRubric({
			format: 'evalbot-rubric',
			formatVersion: 1,
			rubric: { name: 'Old', description: '', context: '', assumptions: [] },
			criteria: [
				{
					id: 'x',
					parentId: null,
					order: 0,
					title: 'Generic',
					description: '',
					weight: 1,
					scaleMin: 0,
					scaleMax: 4,
					levels: DEFAULT_LEVELS.slice(),
					assumptions: [],
					measures: []
				},
				{
					id: 'y',
					parentId: null,
					order: 1,
					title: 'Own',
					description: '',
					weight: 1,
					scaleMin: 1,
					scaleMax: 5,
					levels: FIVE,
					assumptions: [],
					measures: []
				}
			]
		});
		expect(imp.rubric.defaultLevels).toEqual(DEFAULT_LEVELS);
		const by = Object.fromEntries(imp.criteria.map((c) => [c.title, c]));
		expect(by.Generic.levelsMode).toBe('inherit');
		expect(by.Own.levelsMode).toBe('custom');
		expect(by.Own.levels).toEqual(FIVE);
	});
});
