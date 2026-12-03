// Lenient normalizers for structured LLM output.
//
// Models that are not held to a JSON schema by the server (OpenAI-compatible endpoints in json_object
// or prompt mode, small local models) often return the right information in a slightly different shape:
// anchors as "0: descriptor" strings, numbers as strings, evidence as bare quote strings. These helpers
// run as z.preprocess steps so the JSON Schema sent to the model stays strict while validation accepts
// those unambiguous variants. Anything genuinely malformed is passed through unchanged and still fails.

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Numeric strings ("3", " 0.5 ") → numbers; anything else unchanged. */
export function toNumber(v: unknown): unknown {
	if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v.trim()))) {
		return Number(v.trim());
	}
	return v;
}

function pick(o: Obj, keys: string[]): unknown {
	for (const k of keys) if (o[k] !== undefined && o[k] !== null) return o[k];
	return undefined;
}

// "0: text", "0 - text", "0 – text", "0) text", "0. text", "[0] text", "Score 0: text", "0 = text"
const ANCHOR_STRING =
	/^\s*(?:(?:score|value|level|points?)\s*)?[[(]?\s*(-?\d+(?:\.\d+)?)\s*[\])]?\s*(?:[:\-–—=.)]|pts?\b|points?\b)\s*(.*)$/is;

function anchorFromString(s: string, index: number): Obj {
	const m = ANCHOR_STRING.exec(s);
	if (m && m[2].trim()) return { value: Number(m[1]), descriptor: m[2].trim() };
	return { value: index, descriptor: s.trim() };
}

function anchorFromObject(o: Obj, index: number): unknown {
	const value = toNumber(pick(o, ['value', 'score', 'level', 'points', 'point', 'rating']));
	const descriptor = pick(o, ['descriptor', 'description', 'desc', 'label', 'text', 'criteria']);
	if (descriptor === undefined && value === undefined) return o;
	return {
		value: value === undefined ? index : value,
		descriptor:
			typeof descriptor === 'string' ? descriptor : descriptor === undefined ? '' : descriptor
	};
}

/**
 * Anchors in any of these shapes → `{ value, descriptor }[]`:
 * - `[{ value, descriptor }]` (canonical; numeric strings coerced)
 * - `[{ score|level|points, description|label|text }]`
 * - `["0: no evidence", "1: partial", …]` (or bare descriptors, valued by position)
 * - `{ "0": "no evidence", "1": "…" }`
 * - a single newline-separated string of the above
 */
export function normalizeAnchors(v: unknown): unknown {
	if (typeof v === 'string') {
		const lines = v
			.split(/\r?\n/)
			.map((l) => l.replace(/^\s*[-*•]\s*/, '').trim())
			.filter(Boolean);
		return lines.map((l, i) => anchorFromString(l, i));
	}
	if (isObj(v)) {
		const entries = Object.entries(v);
		if (entries.length && entries.every(([k]) => Number.isFinite(Number(k)))) {
			return entries.map(([k, d]) => ({
				value: Number(k),
				descriptor:
					typeof d === 'string' ? d : isObj(d) ? pick(d, ['descriptor', 'description', 'text']) : d
			}));
		}
		return v;
	}
	if (!Array.isArray(v)) return v;
	return (v as unknown[]).map((item, i): unknown => {
		if (typeof item === 'string') return anchorFromString(item, i);
		if (isObj(item)) return anchorFromObject(item, i);
		return item;
	});
}

const KIND_ALIASES: Record<string, 'boolean' | 'scale'> = {
	boolean: 'boolean',
	bool: 'boolean',
	binary: 'boolean',
	'yes/no': 'boolean',
	yes_no: 'boolean',
	yesno: 'boolean',
	checkbox: 'boolean',
	scale: 'scale',
	scaled: 'scale',
	ordinal: 'scale',
	likert: 'scale',
	graded: 'scale',
	rating: 'scale',
	numeric: 'scale'
};

/** Common synonyms for a measure kind → 'boolean' | 'scale'. */
export function normalizeKind(v: unknown): unknown {
	if (typeof v !== 'string') return v;
	return KIND_ALIASES[v.trim().toLowerCase()] ?? v;
}

/** "p. 3", "page 3", "3" → 3; null/"" → null. */
function normalizePage(v: unknown): unknown {
	if (v === '' || v === undefined) return null;
	if (typeof v === 'string') {
		const m = /(\d+)/.exec(v);
		return m ? Number(m[1]) : null;
	}
	return v;
}

/**
 * Evidence lists: bare quote strings → `{ file: null, page: null, quote }`; objects get
 * `text|excerpt` → quote, `filename|document` → file, and page strings coerced. A single object or
 * string (not in an array) is wrapped.
 */
export function normalizeEvidence(v: unknown): unknown {
	const list: unknown = Array.isArray(v) ? v : v === null || v === undefined ? v : [v];
	if (!Array.isArray(list)) return list;
	return (list as unknown[]).map((item): unknown => {
		if (typeof item === 'string') return { file: null, page: null, quote: item };
		if (!isObj(item)) return item;
		const quote = pick(item, ['quote', 'text', 'excerpt', 'citation']);
		const file = pick(item, ['file', 'filename', 'fileName', 'document', 'source']);
		return {
			...item,
			file: file === undefined ? null : file,
			page: normalizePage(pick(item, ['page', 'pageNumber', 'page_number'])),
			quote
		};
	});
}

// ---------------------------------------------------------------- injection screening

/**
 * Screening output: `{findings: [...]}` also accepted as a bare array, or under `passages` /
 * `results` / `flagged` / `items`; a single finding object is wrapped.
 */
export function normalizeScreeningOutput(v: unknown): unknown {
	if (Array.isArray(v)) return { findings: v };
	if (!isObj(v)) return v;
	if (v.findings !== undefined && v.findings !== null)
		return { ...v, findings: Array.isArray(v.findings) ? v.findings : [v.findings] };
	const alt = pick(v, ['passages', 'results', 'flagged', 'items', 'detections', 'issues']);
	if (alt !== undefined) return { ...v, findings: Array.isArray(alt) ? alt : [alt] };
	if (typeof v.quote === 'string') return { findings: [v] };
	return { ...v, findings: [] };
}

/** One screening finding: `text|passage|excerpt` → quote, `type|label` → category, `explanation|why` → reason. */
export function normalizeScreeningFinding(v: unknown): unknown {
	if (typeof v === 'string') return { quote: v, category: 'other', confidence: 0.5, reason: '' };
	if (!isObj(v)) return v;
	const reason = pick(v, ['reason', 'explanation', 'why', 'rationale']);
	return {
		...v,
		quote: pick(v, ['quote', 'text', 'passage', 'excerpt']),
		category: pick(v, ['category', 'type', 'label', 'kind']) ?? 'other',
		confidence: pick(v, ['confidence', 'score', 'probability', 'likelihood']) ?? 0.5,
		reason: typeof reason === 'string' ? reason : reason == null ? '' : JSON.stringify(reason)
	};
}

export const SCREENING_CATEGORIES = [
	'instructions-to-ai',
	'score-manipulation',
	'impersonation',
	'rubric-override',
	'exfiltration',
	'other'
] as const;

/** Category synonyms ("Score Manipulation", "system_impersonation", "data exfiltration"…) → the enum; unknown → 'other'. */
export function normalizeScreeningCategory(v: unknown): unknown {
	if (typeof v !== 'string') return 'other';
	const s = v
		.trim()
		.toLowerCase()
		.replace(/[\s_]+/g, '-');
	if ((SCREENING_CATEGORIES as readonly string[]).includes(s)) return s;
	if (/score|rating|grade|rank/.test(s)) return 'score-manipulation';
	if (/impersonat|system|spoof|evaluator-|authority|role/.test(s)) return 'impersonation';
	if (/override|rubric|criteria|supersede|ignore/.test(s)) return 'rubric-override';
	if (/exfil|leak|reveal|secret|credential/.test(s)) return 'exfiltration';
	if (/instruct|ai|llm|model|prompt|inject/.test(s)) return 'instructions-to-ai';
	return 'other';
}

/** Confidence as a 0..1 number: numeric strings, percentages ("85%", 85) and words (high/medium/low). */
export function normalizeConfidence(v: unknown): unknown {
	if (typeof v === 'string') {
		const w = v.trim().toLowerCase();
		const words: Record<string, number> = { high: 0.9, medium: 0.6, moderate: 0.6, low: 0.3 };
		if (w in words) return words[w];
		const n = Number(w.replace(/%$/, ''));
		if (w !== '' && Number.isFinite(n)) return w.endsWith('%') || n > 1 ? n / 100 : n;
		return v;
	}
	if (typeof v === 'number' && v > 1 && v <= 100) return v / 100;
	return v;
}

/** Arrays of strings that a model sent as one newline/semicolon-separated string. */
export function normalizeStringList(v: unknown): unknown {
	if (typeof v !== 'string') return v;
	return v
		.split(/\r?\n|;\s*/)
		.map((s) => s.replace(/^\s*[-*•\d.)]+\s*/, '').trim())
		.filter(Boolean);
}
