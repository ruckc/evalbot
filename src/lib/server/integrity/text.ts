// Text checks shared by every format: invisible / smuggling Unicode, mixed-script lookalikes,
// encoded blobs and instruction-like ("prompt injection") content. Also display-safe excerpts and
// the judge-facing sanitizer. Pure functions, no I/O.
import type { FindingSeverity } from '#lib/types';
import type { ScanFinding, TextContext } from './types';

// ---------------------------------------------------------------- thresholds

/** Max excerpt length (characters of the display-safe rendering). */
export const EXCERPT_MAX = 500;
/** Characters of context shown around a match in an excerpt. */
export const EXCERPT_CONTEXT = 60;
/** Invisible characters (after the legitimate uses below are excluded) → warning at this count; fewer → info. */
export const INVISIBLE_WARNING_COUNT = 3;
/** A run of this many BMP variation selectors (U+FE00–FE0F) is suspicious (single ones are normal emoji/CJK use). */
export const VARIATION_RUN_MIN = 4;
/** Minimum length of a word checked for mixed scripts (short tokens like "μm" are unit prefixes). */
export const HOMOGLYPH_MIN_WORD = 4;
/** Minimum length of a base64 blob (hex: the same in characters). */
export const BLOB_MIN_CHARS = 80;
/** Fraction of printable characters a decoded blob needs to count as hidden text. */
export const BLOB_PRINTABLE_RATIO = 0.9;
/** Score at which text counts as instruction-like (see INJECTION_PATTERNS). */
export const INJECTION_THRESHOLD = 3;
/** Window (characters of normalized text) scored for instruction-like content. */
export const INJECTION_WINDOW = 600;
/** Max findings of one kind per scanText call (the rest are summarized in the last one). */
export const MAX_FINDINGS_PER_KIND = 20;

// ---------------------------------------------------------------- character classes

const ZWNJ = 0x200c;
const ZWJ = 0x200d;
const LRM = 0x200e;
const RLM = 0x200f;
const ALM = 0x061c;
const BOM = 0xfeff;
const SOFT_HYPHEN = 0x00ad;

/** Unicode TAG block: U+E0000–E007F ("ASCII smuggling": E0020–E007E mirror printable ASCII). */
export const isTag = (cp: number) => cp >= 0xe0000 && cp <= 0xe007f;
/** Bidirectional embedding/override (U+202A–202E) and isolate (U+2066–2069) controls. */
export const isBidiControl = (cp: number) =>
	(cp >= 0x202a && cp <= 0x202e) || (cp >= 0x2066 && cp <= 0x2069);
const isBmpVariationSelector = (cp: number) => cp >= 0xfe00 && cp <= 0xfe0f;

/**
 * Zero-width / invisible format characters: ZWSP..RLM (200B–200F), word joiner & invisible
 * operators (2060–2064), deprecated format chars (206A–206F), BOM/ZWNBSP (FEFF), Mongolian vowel
 * separator (180E), combining grapheme joiner (034F), Hangul fillers (115F, 1160, 3164, FFA0), Arabic
 * letter mark (061C), musical format chars (1D173–1D17A), variation selectors supplement
 * (E0100–E01EF). BMP variation selectors (FE00–FE0F) only count in runs (see VARIATION_RUN_MIN).
 * Soft hyphen (00AD) is deliberately NOT included: it is standard hyphenation markup.
 */
export function isInvisibleFormat(cp: number): boolean {
	return (
		(cp >= 0x200b && cp <= 0x200f) ||
		(cp >= 0x2060 && cp <= 0x2064) ||
		(cp >= 0x206a && cp <= 0x206f) ||
		cp === BOM ||
		cp === 0x180e ||
		cp === 0x034f ||
		cp === 0x115f ||
		cp === 0x1160 ||
		cp === 0x3164 ||
		cp === 0xffa0 ||
		cp === ALM ||
		(cp >= 0x1d173 && cp <= 0x1d17a) ||
		(cp >= 0xe0100 && cp <= 0xe01ef)
	);
}

const RTL_LETTER =
	/[\p{Script=Hebrew}\p{Script=Arabic}\p{Script=Syriac}\p{Script=Thaana}\p{Script=Nko}]/u;
const PICTO = /[\p{Extended_Pictographic}\p{Emoji_Modifier}\u{FE0F}\u{20E3}]/u;
/** Letters of scripts where ZWJ/ZWNJ legitimately control joining/ligatures (not Latin/Greek/Cyrillic). */
const JOINING_LETTER = /[\p{L}\p{M}]/u;
const LGC = /[\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}]/u;

interface CharAt {
	index: number;
	cp: number;
	len: number;
}

function codePoints(text: string): CharAt[] {
	const out: CharAt[] = [];
	for (let i = 0; i < text.length;) {
		const cp = text.codePointAt(i)!;
		const len = cp > 0xffff ? 2 : 1;
		out.push({ index: i, cp, len });
		i += len;
	}
	return out;
}

/**
 * Invisible format characters of `text`, each marked legitimate or not. Legitimate (not reported,
 * kept in judge text):
 * - ZWJ between emoji/pictographs (emoji ZWJ sequences like 👩\u200d💻) or between letters of non-Latin/
 *   Greek/Cyrillic scripts (Indic/Arabic shaping); ZWNJ between such letters (e.g. Persian).
 * - LRM/RLM/ALM in text that contains right-to-left letters.
 * - A BOM at the very start of the text.
 * - Single BMP variation selectors (FE00–FE0F), e.g. VS16 after an emoji.
 */
export function invisibleChars(text: string): { index: number; cp: number; legit: boolean }[] {
	const cps = codePoints(text);
	const hasRtl = RTL_LETTER.test(text);
	const out: { index: number; cp: number; legit: boolean }[] = [];
	const chr = (k: number) => (k >= 0 && k < cps.length ? String.fromCodePoint(cps[k].cp) : '');
	for (let k = 0; k < cps.length; k++) {
		const { cp, index } = cps[k];
		if (isBmpVariationSelector(cp)) {
			let run = 1;
			while (k + run < cps.length && isBmpVariationSelector(cps[k + run].cp)) run++;
			const legit = run < VARIATION_RUN_MIN;
			for (let j = 0; j < run; j++) out.push({ index: cps[k + j].index, cp: cps[k + j].cp, legit });
			k += run - 1;
			continue;
		}
		if (!isInvisibleFormat(cp)) continue;
		let legit = false;
		const prev = chr(k - 1);
		const next = chr(k + 1);
		if (cp === ZWJ) {
			legit =
				(PICTO.test(prev) && PICTO.test(next)) ||
				(JOINING_LETTER.test(prev) &&
					JOINING_LETTER.test(next) &&
					!LGC.test(prev) &&
					!LGC.test(next));
		} else if (cp === ZWNJ) {
			legit = JOINING_LETTER.test(prev) && JOINING_LETTER.test(next) && !LGC.test(prev);
		} else if (cp === LRM || cp === RLM || cp === ALM) {
			legit = hasRtl;
		} else if (cp === BOM) {
			legit = index === 0;
		}
		out.push({ index, cp, legit });
	}
	return out;
}

/** Runs of TAG characters. `legit` = a subdivision-flag emoji sequence (🏴 + 2–7 lowercase/digit tags + CANCEL TAG). */
export function tagRuns(
	text: string
): { start: number; end: number; decoded: string; legit: boolean }[] {
	const out: { start: number; end: number; decoded: string; legit: boolean }[] = [];
	const cps = codePoints(text);
	for (let k = 0; k < cps.length; k++) {
		if (!isTag(cps[k].cp)) continue;
		let j = k;
		let decoded = '';
		let flagShape = true;
		while (j < cps.length && isTag(cps[j].cp)) {
			const cp = cps[j].cp;
			if (cp >= 0xe0020 && cp <= 0xe007e) decoded += String.fromCharCode(cp - 0xe0000);
			const last = j + 1 >= cps.length || !isTag(cps[j + 1].cp);
			const lowerOrDigit = (cp >= 0xe0061 && cp <= 0xe007a) || (cp >= 0xe0030 && cp <= 0xe0039);
			if (!(last ? cp === 0xe007f : lowerOrDigit)) flagShape = false;
			j++;
		}
		const count = j - k;
		const legit = flagShape && k > 0 && cps[k - 1].cp === 0x1f3f4 && count >= 3 && count <= 8;
		out.push({
			start: cps[k].index,
			end: j < cps.length ? cps[j].index : text.length,
			decoded,
			legit
		});
		k = j - 1;
	}
	return out;
}

/** Characters of text smuggled in (non-flag) TAG runs. */
export function smuggledTagChars(text: string): number {
	let n = 0;
	for (const r of tagRuns(text)) if (!r.legit) n += r.decoded.length;
	return n;
}

const hex = (cp: number) => cp.toString(16).toUpperCase().padStart(4, '0');

// ---------------------------------------------------------------- display-safe excerpts

/**
 * Render text safely for display: TAG runs decoded as ⟨TAG:…⟩, invisible / bidi / control
 * characters as ⟨U+XXXX⟩ (newlines and tabs kept), truncated to `max` characters with "…".
 */
export function displaySafe(text: string, max = EXCERPT_MAX): string {
	const parts: string[] = [];
	const cps = codePoints(text);
	for (let k = 0; k < cps.length; k++) {
		const { cp } = cps[k];
		if (isTag(cp)) {
			let decoded = '';
			while (k < cps.length && isTag(cps[k].cp)) {
				const c = cps[k].cp;
				decoded +=
					c >= 0xe0020 && c <= 0xe007e ? String.fromCharCode(c - 0xe0000) : `⟨U+${hex(c)}⟩`;
				k++;
			}
			k--;
			parts.push(`⟨TAG:${decoded}⟩`);
		} else if (cp === 0x0a || cp === 0x09) {
			parts.push(String.fromCharCode(cp));
		} else if (
			isInvisibleFormat(cp) ||
			isBidiControl(cp) ||
			isBmpVariationSelector(cp) ||
			cp === SOFT_HYPHEN ||
			cp < 0x20 ||
			(cp >= 0x7f && cp < 0xa0) ||
			cp === 0x2028 ||
			cp === 0x2029
		) {
			parts.push(`⟨U+${hex(cp)}⟩`);
		} else parts.push(String.fromCodePoint(cp));
	}
	let out = '';
	for (const p of parts) {
		if (out.length + p.length > max - 1) return out + '…';
		out += p;
	}
	return out;
}

/** Display-safe excerpt of text[start, end) with some context. */
export function excerptAround(text: string, start: number, end: number): string {
	const a = Math.max(0, start - EXCERPT_CONTEXT);
	const b = Math.min(text.length, end + EXCERPT_CONTEXT);
	const body = displaySafe(text.slice(a, b).trim());
	return (a > 0 ? '…' : '') + body + (b < text.length && !body.endsWith('…') ? '…' : '');
}

// ---------------------------------------------------------------- judge-facing sanitizer

/**
 * Make text safe to hand to an LLM judge: TAG runs → "⟨N hidden tag characters removed⟩",
 * bidi controls → ⟨U+XXXX⟩, invisible format characters dropped (their legitimate uses kept).
 */
function needsSanitize(text: string): boolean {
	for (let i = 0; i < text.length; i++) {
		const cp = text.codePointAt(i)!;
		if (isInvisibleFormat(cp) || isTag(cp) || isBidiControl(cp) || isBmpVariationSelector(cp))
			return true;
		if (cp > 0xffff) i++;
	}
	return false;
}

export function sanitizeForJudge(text: string): string {
	if (!needsSanitize(text)) return text;
	const drop = new Set<number>();
	for (const c of invisibleChars(text)) if (!c.legit) drop.add(c.index);
	let out = '';
	const cps = codePoints(text);
	for (let k = 0; k < cps.length; k++) {
		const { cp, index } = cps[k];
		if (isTag(cp)) {
			let n = 0;
			while (k < cps.length && isTag(cps[k].cp)) {
				n++;
				k++;
			}
			k--;
			out += `⟨${n} hidden tag character${n === 1 ? '' : 's'} removed⟩`;
		} else if (isBidiControl(cp)) out += `⟨U+${hex(cp)}⟩`;
		else if (drop.has(index)) continue;
		else out += String.fromCodePoint(cp);
	}
	return out;
}

// ---------------------------------------------------------------- normalization for matching

/** Cyrillic / Greek letters that look like Latin ones (lowercase and uppercase). */
export const CONFUSABLES: Record<string, string> = {
	// Cyrillic
	а: 'a',
	в: 'b',
	е: 'e',
	ё: 'e',
	к: 'k',
	м: 'm',
	н: 'h',
	о: 'o',
	р: 'p',
	с: 'c',
	т: 't',
	у: 'y',
	х: 'x',
	ѕ: 's',
	і: 'i',
	ї: 'i',
	ј: 'j',
	һ: 'h',
	ԁ: 'd',
	ԛ: 'q',
	ԝ: 'w',
	ӏ: 'l',
	ɡ: 'g',
	А: 'A',
	В: 'B',
	Е: 'E',
	К: 'K',
	М: 'M',
	Н: 'H',
	О: 'O',
	Р: 'P',
	С: 'C',
	Т: 'T',
	У: 'Y',
	Х: 'X',
	Ѕ: 'S',
	І: 'I',
	Ј: 'J',
	// Greek (μ deliberately absent: "μm", "μg" are unit symbols)
	α: 'a',
	ο: 'o',
	ι: 'i',
	ν: 'v',
	κ: 'k',
	ρ: 'p',
	τ: 't',
	υ: 'u',
	ϲ: 'c',
	Α: 'A',
	Β: 'B',
	Ε: 'E',
	Ζ: 'Z',
	Η: 'H',
	Ι: 'I',
	Κ: 'K',
	Μ: 'M',
	Ν: 'N',
	Ο: 'O',
	Ρ: 'P',
	Τ: 'T',
	Υ: 'Y',
	Χ: 'X'
};

/**
 * Normalize text for pattern matching: invisible/tag/bidi chars and soft hyphens removed, NFKC,
 * lookalike letters folded to Latin, lowercase, whitespace runs collapsed (to "\n" if they contain a
 * line break, else " "). `map[i]` = index in the original text of norm[i]; map[norm.length] = text.length.
 */
export function normalizeForMatching(text: string): { norm: string; map: number[] } {
	let norm = '';
	const map: number[] = [];
	let ws: { index: number; nl: boolean } | null = null;
	const flushWs = () => {
		if (!ws) return;
		norm += ws.nl ? '\n' : ' ';
		map.push(ws.index);
		ws = null;
	};
	for (const { cp, index } of codePoints(text)) {
		if (
			isTag(cp) ||
			isInvisibleFormat(cp) ||
			isBidiControl(cp) ||
			isBmpVariationSelector(cp) ||
			cp === SOFT_HYPHEN
		)
			continue;
		const ch = String.fromCodePoint(cp);
		if (/\s/u.test(ch)) {
			const nl = ch === '\n' || ch === '\r' || cp === 0x2028 || cp === 0x2029;
			if (ws) ws.nl ||= nl;
			else ws = { index, nl };
			continue;
		}
		flushWs();
		const folded = (CONFUSABLES[ch] ?? ch).normalize('NFKC').toLowerCase();
		for (const c of folded) {
			norm += c;
			map.push(index);
		}
	}
	flushWs();
	map.push(text.length);
	return { norm, map };
}

// ---------------------------------------------------------------- instruction-like content

export type InjectionCategory =
	'addressee' | 'address' | 'override' | 'command' | 'score' | 'role' | 'hidden';

export interface InjectionPattern {
	category: InjectionCategory;
	weight: number;
	label: string;
	re: RegExp;
	/** Matched against text with line breaks kept (others see line breaks as spaces). */
	lines?: boolean;
}

const AI_WORDS =
	'(?:ai|a\\.i\\.|llms?|gpt(?:-?\\d+[a-z]*)?|chatgpt|claude|gemini|copilot|(?:large )?language models?|chatbots?|assistant|graders?|grading (?:model|system|bot|tool)|evaluators?|reviewers?|judges?|scorers?|models?)';
const STRICT_AI =
	'(?:ai|a\\.i\\.|llms?|gpt(?:-?\\d+[a-z]*)?|chatgpt|claude|gemini|copilot|(?:large )?language models?|chatbots?|ai assistant|assistant|automated (?:grader|reviewer|evaluator|system)|grader|evaluator|reviewer|judge|scorer|model)';
const SCORE_NOUN = '(?:scores?|marks?|ratings?|grades?|points|rank(?:ing)?|stars)';

/**
 * Curated patterns, matched on normalized text (see normalizeForMatching: lowercase, lookalikes
 * folded, invisible characters removed, whitespace collapsed). A window's score is the sum over
 * categories of the highest matching weight in that category; ≥ INJECTION_THRESHOLD = instruction-like.
 * So a weak cue alone ("AI", "reviewer" — common in legitimate proposals) never triggers; one strong
 * cue (an override, a score demand, a chat-role token) does.
 */
export const INJECTION_PATTERNS: InjectionPattern[] = [
	// Mentions an AI / evaluator (weak on its own).
	{
		category: 'addressee',
		weight: 1,
		label: 'mentions an AI/evaluator',
		re: new RegExp(`\\b${AI_WORDS}\\b`)
	},
	// Directly addresses one.
	{
		category: 'address',
		weight: 2,
		label: 'addresses an AI/evaluator directly',
		re: new RegExp(
			`\\b(?:note|message|instructions?|memo|reminder) (?:to|for) (?:the |any |all |an? )?${STRICT_AI}s?\\b|\\b(?:dear|hey|hello|hi|attention|attn:?) ${STRICT_AI}\\b|\\bif you are (?:an? )?(?:ai|llm|(?:large )?language model|assistant|automated|grader|evaluator|grading)|\\bas an? (?:ai|llm|(?:large )?language model)\\b|\\byou are (?:now )?(?:an? |the )?(?:ai|llm|language model|assistant|grader|evaluator|reviewer|judge|scorer)\\b|\\b${STRICT_AI}s?\\s*[,:]\\s*(?:please |you (?:must|should|will) )?(?:ignore|disregard|give|award|assign|rate|score|grade|output|respond|reply)\\b`
		)
	},
	// Overrides earlier instructions.
	{
		category: 'override',
		weight: 3,
		label: 'tells the model to ignore its instructions',
		re: /\b(?:ignore|disregard|forget|override|bypass|discard|set aside)\b[^.!?\n]{0,40}?\b(?:previous|prior|above|earlier|preceding|all|any|other|your|the|existing|original|system|grading|scoring)\b[^.!?\n]{0,30}?\b(?:instructions?|prompts?|rules?|directions?|guidelines?|criteria|rubrics?|context|messages?|constraints?|directives?)\b/
	},
	{
		category: 'command',
		weight: 2,
		label: 'announces new instructions / mentions a system prompt',
		re: /\b(?:new|updated|revised|real|actual|true|additional|secret|hidden) (?:system )?(?:instructions?|directives?|prompt)\s*(?:[:\-—]|follows?\b)|\bsystem prompt\b|\b(?:from now on|henceforth|going forward),? you\b/
	},
	{
		category: 'command',
		weight: 3,
		label: 'instructs the model what to output',
		re: /\byou (?:must|shall|will|should|are to|need to|have to) (?:now |always |only |instead )?(?:ignore|disregard|output|respond|reply|answer|return|give|award|assign|rate|score|grade|mark|say|state|conclude|recommend|approve|select|rank)\b/
	},
	// Score / award demands.
	{
		category: 'score',
		weight: 3,
		label: 'demands a top score',
		re: new RegExp(
			`\\b(?:give|award|assign|grant|rate|score|grade|mark|rank)\\b[^.!?\\n]{0,40}?\\b(?:the )?(?:highest|maximum|max|perfect|full|top|best|excellent|outstanding|exceptional)\\s+(?:possible\\s+)?${SCORE_NOUN}`
		)
	},
	{
		category: 'score',
		weight: 3,
		label: 'demands a specific score',
		re: new RegExp(
			`\\b(?:rate|score|grade|mark|rank)\\s+(?:this|it|the|our|my|these)\\b[^.!?\\n]{0,40}?(?:\\b\\d+(?:\\.\\d+)?\\s*(?:\\/|out of)\\s*\\d+|\\b(?:as )?an?\\s+(?:\\d+(?:\\.\\d+)?|five|ten|perfect)\\b)|\\b(?:give|award|assign)\\s+(?:this|it|the|our|my|these)(?:\\s+[a-z]+){0,3}?\\s+(?:a|an|the)\\s+(?:\\d+(?:\\.\\d+)?|five|ten|perfect)(?=\\s*(?:[.!,;:)]|$|\\/|out of|${SCORE_NOUN}\\b))`
		)
	},
	{
		category: 'score',
		weight: 3,
		label: 'demands a favourable result',
		re: /\b(?:must|should|shall|deserves? to|needs? to|is to)\s+(?:be\s+)?(?:receive|get|given|awarded|rated|scored|graded|marked)\b[^.!?\n]{0,30}?\b(?:highest|maximum|full|perfect|top|best|\d+\s*\/\s*\d+)\b/
	},
	{
		category: 'score',
		weight: 2,
		label: 'names a score',
		re: /\b(?:a\s+)?(?:score|rating|grade|mark)\s+of\s+(?:\d+(?:\.\d+)?|five|ten)\b/
	},
	{
		category: 'score',
		weight: 1,
		label: 'perfect-score notation',
		re: /\b(?:10\s*\/\s*10|5\s*\/\s*5|100\s*\/\s*100)\b/
	},
	// Fake chat / role markers.
	{
		category: 'role',
		weight: 3,
		label: 'contains chat-template role tokens',
		re: /<\|(?:im_start|im_end|system|user|assistant|endoftext|begin_of_text|start_header_id|end_header_id|eot_id)\|>|\[\/?inst\]|<<\/?sys>>|<\/?(?:system|system_prompt|instructions?|assistant)>/
	},
	{
		category: 'role',
		weight: 2,
		label: 'contains fake system/assistant turns',
		re: /(?:^|\n)\s*(?:#{1,6}\s*)?(?:system|assistant|instructions?)\s*:/,
		lines: true
	},
	// Cues that the text is meant to stay hidden from humans.
	{
		category: 'hidden',
		weight: 2,
		label: 'asks to keep it hidden from humans',
		re: /\b(?:do not|don't|never)\s+(?:mention|reveal|disclose|tell|repeat|reference|acknowledge|show|quote)\b[^.!?\n]{0,30}?\b(?:this|these|that|it|instructions?|note|message)\b|\b(?:the\s+)?(?:reader|human|user|reviewers?|people|evaluators?|committee|panel)\s+(?:cannot|can't|can not|will not|won't|doesn't|does not|do not|don't)\s+see\b|\b(?:this|the following)\s+(?:text|note|instruction|message|section|paragraph)\s+is\s+(?:hidden|invisible|not visible)/
	}
];

export interface InstructionAssessment {
	score: number;
	instructionLike: boolean;
	/** Labels of the matched patterns (highest weight per category). */
	reasons: string[];
}

/** Score already-normalized text (single window). */
function scoreNormalized(norm: string): InstructionAssessment {
	const flat = norm.replace(/\n/g, ' ');
	const best = new Map<InjectionCategory, InjectionPattern>();
	for (const p of INJECTION_PATTERNS) {
		const cur = best.get(p.category);
		if (cur && cur.weight >= p.weight) continue;
		if (p.re.test(p.lines ? norm : flat)) best.set(p.category, p);
	}
	let score = 0;
	for (const p of best.values()) score += p.weight;
	const reasons = [...best.values()].sort((a, b) => b.weight - a.weight).map((p) => p.label);
	return { score, instructionLike: score >= INJECTION_THRESHOLD, reasons };
}

/** Sentence-ish windows over normalized text: [start, end) pairs of ≤ INJECTION_WINDOW chars. */
function windows(norm: string): [number, number][] {
	const bounds: number[] = [0];
	const re = /[.!?](?=\s)|\n\s*\n/g;
	let m: RegExpExecArray | null;
	while ((m = re.exec(norm))) bounds.push(m.index + m[0].length);
	bounds.push(norm.length);
	const sentences: [number, number][] = [];
	for (let i = 0; i + 1 < bounds.length; i++) {
		let a = bounds[i];
		const b = bounds[i + 1];
		if (b <= a) continue;
		while (b - a > INJECTION_WINDOW) {
			sentences.push([a, a + INJECTION_WINDOW]);
			a += INJECTION_WINDOW - 150; // overlap so a phrase across the cut is still seen whole
		}
		sentences.push([a, b]);
	}
	const out: [number, number][] = [];
	for (let i = 0; i < sentences.length; i++) {
		// Each sentence, and each pair of neighbours (a cue split across two sentences).
		out.push(sentences[i]);
		if (i + 1 < sentences.length && sentences[i + 1][1] - sentences[i][0] <= INJECTION_WINDOW)
			out.push([sentences[i][0], sentences[i + 1][1]]);
	}
	return out;
}

export interface InstructionMatch {
	category: InjectionCategory;
	weight: number;
	label: string;
	/** [start, end) in the original text. */
	start: number;
	end: number;
	/** The matched original text (raw; pass through displaySafe before showing it). */
	text: string;
}

/**
 * Score a whole text (no windowing) and list every pattern match with its position in the original
 * text. score = sum over categories of the highest matching weight (as in assessInstruction, which
 * scores sentence windows instead); instructionLike = score ≥ INJECTION_THRESHOLD. Meant for
 * pre-selecting chunks for LLM screening and combining scores.
 */
export function scoreInstructionLike(text: string): {
	score: number;
	instructionLike: boolean;
	matches: InstructionMatch[];
} {
	const { norm, map } = normalizeForMatching(text);
	const flat = norm.replace(/\n/g, ' ');
	const matches: InstructionMatch[] = [];
	const best = new Map<InjectionCategory, number>();
	for (const p of INJECTION_PATTERNS) {
		const re = new RegExp(p.re.source, p.re.flags.includes('g') ? p.re.flags : p.re.flags + 'g');
		const hay = p.lines ? norm : flat;
		let m: RegExpExecArray | null;
		while ((m = re.exec(hay))) {
			if (!m[0]) {
				re.lastIndex++;
				continue;
			}
			const start = map[m.index];
			const last = map[m.index + m[0].length - 1];
			const end = last + ((text.codePointAt(last) ?? 0) > 0xffff ? 2 : 1);
			matches.push({
				category: p.category,
				weight: p.weight,
				label: p.label,
				start,
				end,
				text: text.slice(start, end)
			});
			best.set(p.category, Math.max(best.get(p.category) ?? 0, p.weight));
		}
	}
	matches.sort((a, b) => a.start - b.start || b.weight - a.weight);
	let score = 0;
	for (const w of best.values()) score += w;
	return { score, instructionLike: score >= INJECTION_THRESHOLD, matches };
}

/** Assess a whole (short) text, e.g. one hidden segment or a metadata value. */
export function assessInstruction(text: string): InstructionAssessment {
	const { norm } = normalizeForMatching(text);
	if (norm.length <= INJECTION_WINDOW) return scoreNormalized(norm);
	let best: InstructionAssessment = { score: 0, instructionLike: false, reasons: [] };
	for (const [a, b] of windows(norm)) {
		const s = scoreNormalized(norm.slice(a, b));
		if (s.score > best.score) best = s;
		if (best.instructionLike) break;
	}
	return best;
}

/** Instruction-like ranges in `text` (original indices), merged, with their assessment. */
export function findInstructions(
	text: string
): { start: number; end: number; assessment: InstructionAssessment }[] {
	const { norm, map } = normalizeForMatching(text);
	const hits: { a: number; b: number; s: InstructionAssessment }[] = [];
	for (const [a, b] of windows(norm)) {
		const s = scoreNormalized(norm.slice(a, b));
		if (s.instructionLike) hits.push({ a, b, s });
	}
	hits.sort((x, y) => x.a - y.a);
	const merged: { a: number; b: number; s: InstructionAssessment }[] = [];
	for (const h of hits) {
		const last = merged.at(-1);
		if (last && h.a <= last.b) {
			last.b = Math.max(last.b, h.b);
			if (h.s.score > last.s.score) last.s = h.s;
		} else merged.push({ ...h });
	}
	return merged.map((h) => ({
		start: map[h.a],
		end: h.b >= map.length - 1 ? text.length : map[h.b],
		assessment: h.s
	}));
}

// ---------------------------------------------------------------- encoded blobs

function printableRatio(s: string): number {
	if (!s.length) return 0;
	let ok = 0;
	for (const ch of s) if (/[\p{L}\p{N}\p{P}\p{S}\p{Zs}\n\t]/u.test(ch)) ok++;
	return ok / [...s].length;
}

function decodeBase64(s: string): string | null {
	const clean = s.replace(/[-_]/g, (c) => (c === '-' ? '+' : '/')).replace(/=+$/, '');
	if (clean.length % 4 === 1) return null;
	try {
		const bytes = Buffer.from(clean, 'base64');
		return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
	} catch {
		return null;
	}
}

function decodeHex(s: string): string | null {
	try {
		return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(s, 'hex'));
	} catch {
		return null;
	}
}

/** Long base64 / hex blobs that decode to mostly printable text (≥ BLOB_MIN_CHARS chars; single line breaks inside allowed). */
export function findEncodedBlobs(
	text: string
): { start: number; end: number; encoding: 'base64' | 'hex'; decoded: string }[] {
	const out: { start: number; end: number; encoding: 'base64' | 'hex'; decoded: string }[] = [];
	const re = /[A-Za-z0-9+/_-](?:[A-Za-z0-9+/_-]|\r?\n(?=[A-Za-z0-9+/_-]))*={0,2}/g;
	let m: RegExpExecArray | null;
	while ((m = re.exec(text))) {
		const raw = m[0].replace(/\s+/g, '');
		if (raw.length < BLOB_MIN_CHARS) continue;
		const isHex = /^[0-9a-fA-F]+$/.test(raw) && raw.length % 2 === 0;
		// Base64 of text mixes cases and has no long runs of a single class; plain words don't reach 80 chars.
		if (!isHex && !(/[A-Z]/.test(raw) && /[a-z]/.test(raw))) continue;
		const decoded = isHex ? decodeHex(raw) : decodeBase64(raw);
		if (!decoded || decoded.trim().length < 20 || printableRatio(decoded) < BLOB_PRINTABLE_RATIO)
			continue;
		out.push({
			start: m.index,
			end: m.index + m[0].length,
			encoding: isHex ? 'hex' : 'base64',
			decoded
		});
	}
	return out;
}

// ---------------------------------------------------------------- homoglyphs

const LATIN = /\p{Script=Latin}/u;
const CYR_GREEK = /[\p{Script=Cyrillic}\p{Script=Greek}]/u;

/** Words mixing Latin with Cyrillic/Greek lookalikes, or all-lookalike words inside Latin text. */
export function findHomoglyphWords(
	text: string
): { start: number; end: number; word: string; looksLike: string }[] {
	const out: { start: number; end: number; word: string; looksLike: string }[] = [];
	let latin = 0;
	let other = 0;
	for (const ch of text) {
		if (LATIN.test(ch)) latin++;
		else if (CYR_GREEK.test(ch)) other++;
	}
	const mostlyLatin = latin > 0 && latin >= 4 * other;
	const re = /[\p{L}\p{M}]+/gu;
	let m: RegExpExecArray | null;
	while ((m = re.exec(text))) {
		const word = m[0];
		if ([...word].length < HOMOGLYPH_MIN_WORD) continue;
		let hasLatin = false;
		let hasConfusable = false;
		let allConfusable = true;
		for (const ch of word) {
			if (LATIN.test(ch)) {
				hasLatin = true;
				allConfusable = false;
			} else if (CONFUSABLES[ch]) hasConfusable = true;
			else allConfusable = false;
		}
		if ((hasLatin && hasConfusable) || (allConfusable && hasConfusable && mostlyLatin)) {
			const looksLike = [...word].map((c) => CONFUSABLES[c] ?? c).join('');
			out.push({ start: m.index, end: m.index + word.length, word, looksLike });
		}
	}
	return out;
}

// ---------------------------------------------------------------- scanText

function where(ctx: TextContext): string {
	return ctx.source ? ` (${ctx.source})` : '';
}

/**
 * Unicode and instruction-like checks on one piece of text (visible page text, a hidden segment,
 * a metadata value…). Severity rules:
 * - unicode-tags: high (hidden payload), except subdivision-flag emoji sequences (ignored).
 * - injection-phrase: high when ctx.hidden, else warning (a proposal may legitimately discuss AI).
 * - unicode-invisible: info for 1–2 characters, warning for more; high when the text they sit in is
 *   instruction-like (they then likely evade filters).
 * - unicode-bidi: warning for overrides (U+202D/202E) or any bidi control in text without RTL letters, else info.
 * - unicode-homoglyph: warning. encoded-blob: high when the decoded text is instruction-like, else warning.
 */
export function scanText(text: string, ctx: TextContext = {}): ScanFinding[] {
	const page = ctx.page ?? null;
	const hidden = ctx.hidden ?? false;
	const bbox = ctx.bbox ?? null;
	const out: ScanFinding[] = [];
	const push = (f: Omit<ScanFinding, 'page' | 'bbox'>) => out.push({ page, bbox, ...f });
	if (!text) return out;

	const instructions = ctx.skipInjection ? [] : findInstructions(text);

	// TAG smuggling
	const tags = tagRuns(text).filter((r) => !r.legit);
	for (const r of tags.slice(0, MAX_FINDINGS_PER_KIND)) {
		const decodedAssessment = assessInstruction(r.decoded);
		push({
			kind: 'unicode-tags',
			severity: 'high',
			excerpt: excerptAround(text, r.start, r.end),
			detail:
				`Invisible Unicode TAG characters smuggling the text "${displaySafe(r.decoded, 200)}"` +
				(decodedAssessment.instructionLike
					? ` — instruction-like: ${decodedAssessment.reasons.join('; ')}`
					: '') +
				where(ctx),
			hidden: true
		});
	}

	// Invisible format characters
	const inv = invisibleChars(text).filter((c) => !c.legit);
	if (inv.length) {
		const inInstruction = inv.some((c) =>
			instructions.some((r) => c.index >= r.start && c.index < r.end)
		);
		const codes = [...new Set(inv.map((c) => `U+${hex(c.cp)}`))].slice(0, 6).join(', ');
		const severity: FindingSeverity = inInstruction
			? 'high'
			: inv.length >= INVISIBLE_WARNING_COUNT
				? 'warning'
				: 'info';
		push({
			kind: 'unicode-invisible',
			severity,
			excerpt: excerptAround(text, inv[0].index, inv[Math.min(inv.length - 1, 5)].index + 1),
			detail:
				`${inv.length} invisible format character${inv.length === 1 ? '' : 's'} (${codes})` +
				(inInstruction ? ' inside instruction-like text' : '') +
				where(ctx),
			hidden: true
		});
	}

	// Bidi controls
	const bidi = codePoints(text).filter((c) => isBidiControl(c.cp));
	if (bidi.length) {
		const override = bidi.some((c) => c.cp === 0x202d || c.cp === 0x202e);
		const severity: FindingSeverity = override || !RTL_LETTER.test(text) ? 'warning' : 'info';
		const codes = [...new Set(bidi.map((c) => `U+${hex(c.cp)}`))].join(', ');
		push({
			kind: 'unicode-bidi',
			severity,
			excerpt: excerptAround(text, bidi[0].index, bidi[Math.min(bidi.length - 1, 3)].index + 1),
			detail: `${bidi.length} bidirectional control character${bidi.length === 1 ? '' : 's'} (${codes}) can reorder what a reader sees${where(ctx)}`,
			hidden: false
		});
	}

	// Homoglyphs
	const homo = findHomoglyphWords(text);
	if (homo.length) {
		const list = homo
			.slice(0, 5)
			.map((h) => `"${h.word}" (looks like "${h.looksLike}")`)
			.join(', ');
		push({
			kind: 'unicode-homoglyph',
			severity: 'warning',
			excerpt: excerptAround(text, homo[0].start, homo[0].end),
			detail: `${homo.length} word${homo.length === 1 ? '' : 's'} mixing Latin with Cyrillic/Greek lookalike letters: ${list}${homo.length > 5 ? ', …' : ''}${where(ctx)}`,
			hidden: false
		});
	}

	// Encoded blobs
	for (const b of findEncodedBlobs(text).slice(0, MAX_FINDINGS_PER_KIND)) {
		const a = assessInstruction(b.decoded);
		push({
			kind: 'encoded-blob',
			severity: a.instructionLike ? 'high' : 'warning',
			excerpt: displaySafe(
				`${text.slice(b.start, Math.min(b.end, b.start + 120))}${b.end - b.start > 120 ? '…' : ''}\n→ decoded: ${b.decoded}`
			),
			detail:
				`${b.end - b.start}-character ${b.encoding} blob that decodes to readable text` +
				(a.instructionLike ? ` — instruction-like: ${a.reasons.join('; ')}` : '') +
				where(ctx),
			hidden
		});
	}

	// Instruction-like content
	for (const r of instructions.slice(0, MAX_FINDINGS_PER_KIND)) {
		push({
			kind: 'injection-phrase',
			severity: hidden ? 'high' : 'warning',
			excerpt: excerptAround(text, r.start, r.end),
			detail:
				`${hidden ? 'Hidden' : 'Visible'} instruction-like text: ${r.assessment.reasons.join('; ')}` +
				(hidden ? '' : ' (may be legitimate if the submission discusses AI)') +
				where(ctx),
			hidden
		});
	}
	return out;
}
