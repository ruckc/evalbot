import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { extractJsonCandidates, parseStructured, relaxJson } from './json';

const schema = z.object({ score: z.number(), note: z.string() });
const obj = { score: 2, note: 'Uses `code` and {braces} in text' };
const json = JSON.stringify(obj, null, 2);
const parse = (text: string) => parseStructured(text, schema);

describe('structured output extraction', () => {
	it.each([
		['bare JSON', json],
		['```json fence', '```json\n' + json + '\n```'],
		[
			'```JSON fence with prose around',
			'Here is the result:\n```JSON\n' + json + '\n```\nLet me know!'
		],
		['~~~ fence', '~~~json\n' + json + '\n~~~'],
		['unclosed fence (truncated)', '```json\n' + json],
		[
			'backticks inside JSON strings',
			'```json\n' + JSON.stringify({ score: 2, note: 'see ```x``` here' }) + '\n```'
		],
		[
			'two blocks, the answer second',
			'Example:\n```json\n{"example": true}\n```\nAnswer:\n```json\n' + json + '\n```'
		],
		['brackets in leading prose', 'Per [1] and [2], {"score": 2, "note": "n"} is my answer.'],
		[
			'jsonc comments and trailing commas',
			'```jsonc\n{\n  // the score\n  "score": 2, /* ok */\n  "note": "n",\n}\n```'
		],
		['single-line fence', '```json {"score": 2, "note": "n"}```'],
		['fence with indentation', '  ```json\n  ' + JSON.stringify(obj) + '\n  ```'],
		['wrapped and fenced', '```json\n' + JSON.stringify({ result: obj }) + '\n```'],
		['BOM prefix', '﻿' + json]
	])('parses %s', (_name, text) => {
		const r = parse(text);
		expect(r.ok, r.ok ? '' : r.error).toBe(true);
		if (r.ok) expect(r.value.score).toBe(2);
	});

	it('reports a fence when nothing parses', () => {
		const r = parse('```json\n{ not json at all\n```');
		expect(r.ok).toBe(false);
		if (!r.ok) expect(r.error).toContain('code fence was present');
	});

	it('names the shape when JSON parses but does not match', () => {
		const r = parse('```json\n{"verdict": "good"}\n```');
		expect(r.ok).toBe(false);
		if (!r.ok) expect(r.error).toContain('"verdict"');
	});

	it('relaxJson leaves strings alone', () => {
		expect(JSON.parse(relaxJson('{"a": "x // y, /* z */", "b": [1,2,],}'))).toEqual({
			a: 'x // y, /* z */',
			b: [1, 2]
		});
	});

	it('returns each candidate once', () => {
		const c = extractJsonCandidates('```json\n{"a":1}\n```');
		expect(c).toEqual([{ a: 1 }]);
	});
});
