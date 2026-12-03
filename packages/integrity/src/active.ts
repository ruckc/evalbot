// Active content: things a PDF / Word viewer may DO when an evaluator opens the original file
// (run JavaScript, launch programs, fetch remote templates or images, update DDE fields…). Nothing is
// ever executed or evaluated here: PDFs are read as bytes and parsed into plain dictionaries (streams
// inflated with size caps), .docx relationships, content types and field codes as XML / text. Code
// and targets are only matched with regular expressions. Every finding carries an ActiveContentDetail
// (trigger, mechanism, plain summary, defanged targets, recognized behaviours, display-safe code,
// payload facts). Findings are kind 'pdf-active-content' / 'docx-active-content', page null
// (document level) unless a field's page is known, hidden false.
import { Unzlib } from 'fflate';
import { sha256Hex } from './fingerprint.ts';
import { displaySafe, scanText, assessInstruction } from './text.ts';
import { parseTree, decodeXml, type XNode } from './xml.ts';
import { unzipParts } from './zip.ts';
import type { ActiveContentDetail, FindingSeverity, ScanFinding } from './types.ts';

/** Max inflated size of one PDF object stream, and of all decoded streams of a file together. */
export const OBJSTM_MAX_BYTES = 16 * 1024 * 1024;
export const OBJSTM_TOTAL_MAX_BYTES = 64 * 1024 * 1024;
/** Max decoded size of one JavaScript stream. */
export const JS_STREAM_MAX_BYTES = 4 * 1024 * 1024;
/** Embedded files / OLE parts up to this size are decoded and hashed (sha256); larger ones are not. */
export const PAYLOAD_HASH_MAX_BYTES = 16 * 1024 * 1024;
/** Max characters of code / command text kept in ActiveContentDetail.code. */
export const ACTIVE_CODE_MAX_CHARS = 4096;
/** Max active-content findings per file (the rest are summarized in one finding). */
export const MAX_ACTIVE_FINDINGS = 50;

/** File extensions treated as executable / script payloads in embedded files. */
export const EXECUTABLE_EXTENSIONS = new Set([
	'exe',
	'com',
	'scr',
	'pif',
	'bat',
	'cmd',
	'ps1',
	'psm1',
	'vbs',
	'vbe',
	'js',
	'jse',
	'wsf',
	'wsh',
	'hta',
	'msi',
	'msp',
	'dll',
	'cpl',
	'jar',
	'lnk',
	'reg',
	'sh',
	'app',
	'docm',
	'xlsm',
	'pptm',
	'dotm',
	'iso',
	'img'
]);

const SAFE_SCHEMES = new Set(['http', 'https', 'mailto']);

type ActiveKind = 'pdf-active-content' | 'docx-active-content';

function finding(
	kind: ActiveKind,
	severity: FindingSeverity,
	detail: string,
	excerpt: string,
	page: number | null,
	activeContent: ActiveContentDetail
): ScanFinding {
	return {
		page,
		kind,
		severity,
		excerpt: excerpt ? displaySafe(excerpt, 300) : '',
		detail,
		hidden: false,
		bbox: null,
		activeContent
	};
}

/** Scheme of a URI-ish target ("file", "javascript", "smb"…); UNC paths → "unc"; drive paths → "file"; none → null. */
export function uriScheme(target: string): string | null {
	const t = target.trim();
	if (/^\\\\|^\/\//.test(t)) return 'unc';
	if (/^[a-z]:[\\/]/i.test(t)) return 'file';
	const m = /^([a-z][a-z0-9+.-]*):/i.exec(t);
	return m ? m[1].toLowerCase() : null;
}

const DEFANGED_SCHEMES: Record<string, string> = { http: 'hxxp', https: 'hxxps', ftp: 'fxp' };

/**
 * A target made safe to show: http(s)/ftp schemes defanged (hxxps://), dots in host names bracketed
 * (evil[.]example), UNC server names likewise, then display-safe (control/bidi/tag characters visible).
 */
export function defang(target: string): string {
	let s = target.trim();
	const url = /^([a-z][a-z0-9+.-]*):\/\/([^/?#\s\\]*)/i.exec(s);
	if (url) {
		const scheme = DEFANGED_SCHEMES[url[1].toLowerCase()] ?? url[1];
		s = `${scheme}://${url[2].replace(/\./g, '[.]')}${s.slice(url[0].length)}`;
	} else {
		const unc = /^(\\\\|\/\/)([^\\/\s]+)/.exec(s);
		if (unc) s = `${unc[1]}${unc[2].replace(/\./g, '[.]')}${s.slice(unc[0].length)}`;
	}
	return displaySafe(s, 500);
}

const extOf = (name: string) => /\.([a-z0-9]{1,6})$/i.exec(name.trim())?.[1].toLowerCase() ?? '';
const isExecutable = (name: string) => EXECUTABLE_EXTENSIONS.has(extOf(name));

/** Display-safe code, capped at ACTIVE_CODE_MAX_CHARS (the slice before escaping bounds the work). */
function safeCode(code: string | null): { code: string | null; codeTruncated: boolean } {
	if (code == null) return { code: null, codeTruncated: false };
	const slice = code.slice(0, ACTIVE_CODE_MAX_CHARS * 2);
	const safe = displaySafe(slice, ACTIVE_CODE_MAX_CHARS);
	const truncated = code.length > slice.length || (safe.endsWith('…') && !slice.endsWith('…'));
	return { code: safe, codeTruncated: truncated };
}

/** URLs and UNC paths mentioned in code / command text (max 10, raw). */
function mentionedTargets(text: string): string[] {
	const out = new Set<string>();
	const re =
		/\b(?:https?|ftp|file|smb|ldap|ms-[a-z-]+|search-ms):\/\/[^\s'"`()<>\\{}|^]+|(?<![\w:\\])\\\\[A-Za-z0-9._-]+\\[^\s'"`()<>]+/gi;
	let m: RegExpExecArray | null;
	while ((m = re.exec(text)) && out.size < 10) out.add(m[0].replace(/[.,;]+$/, ''));
	return [...out];
}

const joinAnd = (xs: string[]) =>
	xs.length <= 1 ? (xs[0] ?? '') : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`;

/** Behaviours recognized in PDF JavaScript (regex only; never run). */
const JS_BEHAVIOURS: { re: RegExp; label: string; verb: string }[] = [
	{ re: /\blaunchURL\s*\(/, label: 'opens URL (app.launchURL)', verb: 'opens a web address' },
	{ re: /\bgetURL\s*\(/, label: 'opens URL (getURL)', verb: 'opens a web address' },
	{ re: /\bsubmitForm\s*\(/, label: 'submits form (submitForm)', verb: 'sends form data' },
	{
		re: /\bexportDataObject\s*\(/,
		label: 'exports embedded file (exportDataObject)',
		verb: 'extracts and opens an embedded file'
	},
	{
		re: /\bimportDataObject\s*\(/,
		label: 'imports a file (importDataObject)',
		verb: 'imports a file into the PDF'
	},
	{
		re: /\b(?:mailDoc|mailForm|mailMsg)\s*\(/,
		label: 'emails the document (mailDoc/mailForm)',
		verb: 'emails the document or its data'
	},
	{
		re: /\b(?:setTimeOut|setInterval)\s*\(/,
		label: 'runs code on a timer (app.setTimeOut/setInterval)',
		verb: 'schedules more code to run later'
	},
	{
		re: /\bopenDoc\s*\(/,
		label: 'opens another document (app.openDoc)',
		verb: 'opens another document'
	},
	{
		re: /\bexecMenuItem\s*\(/,
		label: 'runs a menu command (app.execMenuItem)',
		verb: 'runs a reader menu command'
	},
	{
		re: /\bNet\.HTTP\b|\bSOAP\.(?:request|connect|stream)\b/,
		label: 'makes network requests (Net.HTTP/SOAP)',
		verb: 'makes network requests'
	},
	{ re: /\bapp\.alert\s*\(/, label: 'shows a dialog (app.alert)', verb: 'shows a dialog' },
	{ re: /\.print\s*\(/, label: 'prints (print)', verb: 'prints the document' },
	{ re: /\butil\.printd\s*\(/, label: 'formats dates (util.printd)', verb: 'formats dates' }
];

/** Behaviours of a piece of JavaScript: [labels, verbs]. */
export function jsBehaviours(code: string): { behaviours: string[]; verbs: string[] } {
	const behaviours: string[] = [];
	const verbs: string[] = [];
	for (const b of JS_BEHAVIOURS)
		if (b.re.test(code)) {
			behaviours.push(b.label);
			if (!verbs.includes(b.verb)) verbs.push(b.verb);
		}
	const obf = [
		/\beval\s*\(/.test(code) && 'eval',
		/\bunescape\s*\(/.test(code) && 'unescape',
		/\bfromCharCode\s*\(/.test(code) && 'String.fromCharCode',
		/\batob\s*\(/.test(code) && 'atob',
		/(?:\\x[0-9a-f]{2}|\\u[0-9a-f]{4}|%u[0-9a-f]{4}){16}/i.test(code) && 'escaped strings'
	].filter((x): x is string => !!x);
	if (obf.length) {
		behaviours.push(`obfuscated (${obf.join('/')})`);
		verbs.push('hides what it does (obfuscated code)');
	}
	return { behaviours, verbs };
}

// ================================================================ PDF

/** A parsed PDF value (nothing more than data: dictionaries, arrays, names, strings, numbers, refs). */
type PdfValue =
	| { t: 'dict'; v: Map<string, PdfValue> }
	| { t: 'arr'; v: PdfValue[] }
	| { t: 'name'; v: string }
	| { t: 'str'; v: string }
	| { t: 'num'; v: number }
	| { t: 'ref'; n: number; g: number }
	| { t: 'kw'; v: string };
type PdfDict = Map<string, PdfValue>;

const WS = new Set(['\0', '\t', '\n', '\f', '\r', ' ']);
const DELIM = new Set(['(', ')', '<', '>', '[', ']', '{', '}', '/', '%']);
const MAX_DEPTH = 64;

function skipWs(s: string, i: number): number {
	while (i < s.length) {
		if (WS.has(s[i])) i++;
		else if (s[i] === '%') {
			while (i < s.length && s[i] !== '\n' && s[i] !== '\r') i++;
		} else break;
	}
	return i;
}

function literal(s: string, i: number): [string, number] {
	let depth = 0;
	let out = '';
	const map: Record<string, string> = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f' };
	for (let k = i; k < s.length; k++) {
		const c = s[k];
		if (c === '\\') {
			const n = s[k + 1] ?? '';
			if (n in map) out += map[n];
			else if (/[0-7]/.test(n)) {
				const oct = /^[0-7]{1,3}/.exec(s.slice(k + 1, k + 4))![0];
				out += String.fromCharCode(parseInt(oct, 8) & 0xff);
				k += oct.length - 1;
			} else if (n === '\r') {
				if (s[k + 2] === '\n') k++;
			} else if (n !== '\n') out += n;
			k++;
			continue;
		}
		if (c === '(') {
			if (depth++ > 0) out += c;
			continue;
		}
		if (c === ')') {
			if (--depth === 0) return [out, k + 1];
			out += c;
			continue;
		}
		out += c;
	}
	return [out, s.length];
}

function hexStr(s: string, i: number): [string, number] {
	const end = s.indexOf('>', i);
	const hex = s.slice(i + 1, end < 0 ? s.length : end).replace(/[^0-9a-fA-F]/g, '');
	let out = '';
	for (let k = 0; k < hex.length; k += 2)
		out += String.fromCharCode(parseInt(hex.slice(k, k + 2).padEnd(2, '0'), 16));
	return [out, end < 0 ? s.length : end + 1];
}

function regularEnd(s: string, i: number): number {
	while (i < s.length && !WS.has(s[i]) && !DELIM.has(s[i])) i++;
	return i;
}

/** Parse one PDF value at `i`. Returns [value | null, next index] (always advances on garbage). */
function parseValue(s: string, i: number, depth = 0): [PdfValue | null, number] {
	i = skipWs(s, i);
	if (i >= s.length) return [null, i];
	if (depth > MAX_DEPTH) return [null, s.length];
	const c = s[i];
	if (c === '<' && s[i + 1] === '<') {
		const v: PdfDict = new Map();
		i += 2;
		while (i < s.length) {
			i = skipWs(s, i);
			if (s.startsWith('>>', i)) return [{ t: 'dict', v }, i + 2];
			if (s[i] !== '/') {
				const [, j] = parseValue(s, i, depth + 1);
				i = j > i ? j : i + 1;
				continue;
			}
			const [key, j] = parseValue(s, i, depth + 1);
			const [val, k] = parseValue(s, j, depth + 1);
			if (key?.t === 'name' && val) v.set(key.v, val);
			i = k > i ? k : i + 1;
		}
		return [{ t: 'dict', v }, i];
	}
	if (c === '[') {
		const v: PdfValue[] = [];
		i++;
		while (i < s.length) {
			i = skipWs(s, i);
			if (s[i] === ']') return [{ t: 'arr', v }, i + 1];
			const [val, j] = parseValue(s, i, depth + 1);
			if (val) v.push(val);
			i = j > i ? j : i + 1;
		}
		return [{ t: 'arr', v }, i];
	}
	if (c === '(') {
		const [v, j] = literal(s, i);
		return [{ t: 'str', v }, j];
	}
	if (c === '<') {
		const [v, j] = hexStr(s, i);
		return [{ t: 'str', v }, j];
	}
	if (c === '/') {
		const end = regularEnd(s, i + 1);
		const v = s
			.slice(i + 1, end)
			.replace(/#([0-9a-fA-F]{2})/g, (_, h: string) => String.fromCharCode(parseInt(h, 16)));
		return [{ t: 'name', v }, end];
	}
	if (/[0-9+\-.]/.test(c)) {
		const end = regularEnd(s, i);
		const n = Number(s.slice(i, end));
		if (/^\d+$/.test(s.slice(i, end))) {
			const ref = /^\s+(\d+)\s+R(?![^\s<>[\]()/%{}])/.exec(s.slice(end, end + 32));
			if (ref) return [{ t: 'ref', n, g: Number(ref[1]) }, end + ref[0].length];
		}
		return [Number.isFinite(n) ? { t: 'num', v: n } : null, Math.max(end, i + 1)];
	}
	const end = regularEnd(s, i);
	if (end === i) return [null, i + 1];
	return [{ t: 'kw', v: s.slice(i, end) }, end];
}

/** Text string decoding: UTF-16BE/LE with BOM, UTF-8 with BOM, else PDFDocEncoding ≈ Latin-1. */
function textString(raw: string): string {
	const b0 = raw.charCodeAt(0);
	const b1 = raw.charCodeAt(1);
	if ((b0 === 0xfe && b1 === 0xff) || (b0 === 0xff && b1 === 0xfe)) {
		const be = b0 === 0xfe;
		let out = '';
		for (let k = 2; k + 1 < raw.length; k += 2) {
			const hi = raw.charCodeAt(be ? k : k + 1);
			const lo = raw.charCodeAt(be ? k + 1 : k);
			out += String.fromCharCode((hi << 8) | lo);
		}
		return out;
	}
	if (b0 === 0xef && b1 === 0xbb && raw.charCodeAt(2) === 0xbf)
		return new TextDecoder().decode(Uint8Array.from(raw.slice(3), (c) => c.charCodeAt(0) & 0xff));
	return raw;
}

/** Inflate a zlib stream with a size cap; null when it fails or exceeds the cap. */
function inflateCapped(data: Uint8Array, cap: number): Uint8Array | null {
	const chunks: Uint8Array[] = [];
	let total = 0;
	let over = false;
	try {
		const u = new Unzlib((chunk) => {
			total += chunk.length;
			if (total > cap) {
				over = true;
				throw new Error('over cap');
			}
			chunks.push(chunk);
		});
		u.push(data, true);
	} catch {
		if (over || !chunks.length) return null;
	}
	if (over) return null;
	const out = new Uint8Array(total);
	let o = 0;
	for (const c of chunks) {
		out.set(c, o);
		o += c.length;
	}
	return out;
}

const latin1 = (b: Uint8Array) => new TextDecoder('latin1').decode(b);

function asciiHex(data: Uint8Array): Uint8Array {
	const s = latin1(data);
	const end = s.indexOf('>');
	const hex = (end < 0 ? s : s.slice(0, end)).replace(/[^0-9a-fA-F]/g, '');
	const out = new Uint8Array(Math.ceil(hex.length / 2));
	for (let k = 0; k < hex.length; k += 2)
		out[k / 2] = parseInt(hex.slice(k, k + 2).padEnd(2, '0'), 16);
	return out;
}

function ascii85(data: Uint8Array): Uint8Array | null {
	const s = latin1(data).replace(/\s+/g, '').replace(/^<~/, '');
	const end = s.indexOf('~>');
	const body = end < 0 ? s : s.slice(0, end);
	const out: number[] = [];
	let group: number[] = [];
	const flush = (n: number) => {
		while (group.length < 5) group.push(84);
		let v = 0;
		for (const g of group) v = v * 85 + g;
		const bytes = [(v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff];
		out.push(...bytes.slice(0, n));
		group = [];
	};
	for (const ch of body) {
		if (ch === 'z' && group.length === 0) {
			out.push(0, 0, 0, 0);
			continue;
		}
		const c = ch.charCodeAt(0) - 33;
		if (c < 0 || c > 84) return null;
		group.push(c);
		if (group.length === 5) flush(4);
	}
	if (group.length) flush(group.length - 1);
	return Uint8Array.from(out);
}

interface RawObject {
	/** The object's value text (stream data excluded). */
	text: string;
	/** Stream data range in the file (absolute offsets), when the object is a stream. */
	stream: { start: number; end: number } | null;
}

/** Read-only view of a PDF's objects with lazily parsed values and a shared decompression budget. */
class PdfFile {
	readonly s: string;
	readonly objects = new Map<string, RawObject>();
	readonly trailers: PdfDict[] = [];
	private parsed = new Map<string, PdfValue | null>();
	/** Bytes left for decompression (object streams, JavaScript, embedded files). */
	budget = OBJSTM_TOTAL_MAX_BYTES;

	readonly bytes: Uint8Array;

	constructor(bytes: Uint8Array) {
		this.bytes = bytes;
		this.s = latin1(bytes);
		const s = this.s;
		const re = /(\d+)\s+(\d+)\s+obj\b/g;
		let m: RegExpExecArray | null;
		const objStms: string[] = [];
		while ((m = re.exec(s))) {
			const start = m.index + m[0].length;
			let end = s.indexOf('endobj', start);
			if (end < 0) end = s.length;
			let text = s.slice(start, end);
			let stream: RawObject['stream'] = null;
			const st = /\bstream(?:\r\n|\n|\r)/.exec(text);
			if (st) {
				const dataStart = start + st.index + st[0].length;
				let dataEnd = s.lastIndexOf('endstream', end);
				if (dataEnd < dataStart) dataEnd = end;
				text = text.slice(0, st.index);
				stream = { start: dataStart, end: dataEnd };
				re.lastIndex = Math.max(re.lastIndex, dataEnd);
			}
			const key = `${m[1]} ${m[2]}`;
			this.objects.set(key, { text, stream });
			if (stream && /\/ObjStm\b/.test(text)) objStms.push(key);
		}
		// Object streams (PDF 1.5+): members become objects "num 0".
		for (const key of objStms) {
			const dict = this.dict(this.value(key));
			if (!dict || this.name(dict.get('Type')) !== 'ObjStm') continue;
			const data = this.decodeStream(key, OBJSTM_MAX_BYTES);
			if (!data.bytes) continue;
			const text = latin1(data.bytes);
			const n = this.num(dict.get('N')) ?? 0;
			const first = this.num(dict.get('First')) ?? 0;
			const nums = text.slice(0, first).trim().split(/\s+/).map(Number);
			for (let i = 0; i < n && 2 * i + 1 < nums.length; i++) {
				const a = first + nums[2 * i + 1];
				const b = i + 1 < n && 2 * i + 3 < nums.length ? first + nums[2 * i + 3] : text.length;
				const k = `${nums[2 * i]} 0`;
				if (Number.isFinite(a) && a <= text.length && !this.objects.has(k))
					this.objects.set(k, { text: text.slice(a, b), stream: null });
			}
		}
		// Trailer dictionaries (classic xref tables); xref streams are objects with /Type /XRef.
		const tr = /trailer\s*(<<[\s\S]*?>>)\s*startxref/g;
		let t: RegExpExecArray | null;
		while ((t = tr.exec(s))) {
			const [v] = parseValue(t[1], 0);
			if (v?.t === 'dict') this.trailers.push(v.v);
		}
		for (const key of this.objects.keys()) {
			const d = this.dict(this.value(key));
			if (d && this.name(d.get('Type')) === 'XRef') this.trailers.push(d);
		}
	}

	value(key: string): PdfValue | null {
		if (this.parsed.has(key)) return this.parsed.get(key)!;
		const o = this.objects.get(key);
		this.parsed.set(key, null); // guards against re-entry
		const v = o ? parseValue(o.text, 0)[0] : null;
		this.parsed.set(key, v);
		return v;
	}

	resolve(v: PdfValue | null | undefined): PdfValue | null {
		let cur = v ?? null;
		for (let i = 0; cur?.t === 'ref' && i < 32; i++) cur = this.value(`${cur.n} ${cur.g}`);
		return cur?.t === 'ref' ? null : cur;
	}

	dict(v: PdfValue | null | undefined): PdfDict | null {
		const r = this.resolve(v);
		return r?.t === 'dict' ? r.v : null;
	}
	arr(v: PdfValue | null | undefined): PdfValue[] | null {
		const r = this.resolve(v);
		return r?.t === 'arr' ? r.v : null;
	}
	name(v: PdfValue | null | undefined): string | null {
		const r = this.resolve(v);
		return r?.t === 'name' ? r.v : null;
	}
	num(v: PdfValue | null | undefined): number | null {
		const r = this.resolve(v);
		return r?.t === 'num' ? r.v : null;
	}
	str(v: PdfValue | null | undefined): string | null {
		const r = this.resolve(v);
		return r?.t === 'str' ? textString(r.v) : null;
	}

	/**
	 * Decoded data of stream object `key` (FlateDecode / ASCIIHex / ASCII85, no predictors), capped at
	 * `cap` and the file's remaining budget. `bytes` null with a reason when it cannot be decoded.
	 */
	decodeStream(key: string, cap: number): { bytes: Uint8Array | null; reason: string | null } {
		const o = this.objects.get(key);
		const dict = this.dict(this.value(key));
		if (!o?.stream || !dict) return { bytes: null, reason: 'not a stream' };
		const start = o.stream.start;
		let end = o.stream.end;
		const len = this.num(dict.get('Length'));
		if (len != null && len >= 0 && start + len <= end) end = start + len;
		else {
			if (this.bytes[end - 1] === 0x0a) end--;
			if (this.bytes[end - 1] === 0x0d) end--;
		}
		let data: Uint8Array = this.bytes.subarray(start, end);
		const f = this.resolve(dict.get('Filter'));
		const filters = (f?.t === 'arr' ? f.v : f ? [f] : [])
			.map((x) => this.name(x))
			.filter((x): x is string => !!x);
		const parms = this.resolve(dict.get('DecodeParms'));
		const predictor = (p: PdfValue | null) => (this.num(this.dict(p)?.get('Predictor')) ?? 1) > 1;
		if (parms && (parms.t === 'arr' ? parms.v.some((p) => predictor(p)) : predictor(parms)))
			return { bytes: null, reason: 'uses a predictor (not decoded)' };
		for (const name of filters) {
			const limit = Math.min(cap, this.budget);
			let next: Uint8Array | null;
			if (name === 'FlateDecode' || name === 'Fl') next = inflateCapped(data, limit);
			else if (name === 'ASCIIHexDecode' || name === 'AHx') next = asciiHex(data);
			else if (name === 'ASCII85Decode' || name === 'A85') next = ascii85(data);
			else return { bytes: null, reason: `encoded with /${name} (not decoded)` };
			if (!next || next.length > limit)
				return { bytes: null, reason: 'too large or damaged to decode within the scan limits' };
			this.budget -= next.length;
			data = next;
		}
		if (data.length > cap)
			return { bytes: null, reason: 'too large to decode within the scan limits' };
		return { bytes: data, reason: null };
	}
}

/** Where an action is triggered from. `user`: needs a deliberate click (links). */
interface TriggerCtx {
	trigger: string;
	/** Mechanism detail for the explanation, e.g. "OpenAction", "additional action /AA". */
	via: string | null;
	user: boolean;
	page: number | null;
}

/** An active-content item before grouping. */
interface Item {
	severity: FindingSeverity;
	mechanism: string;
	/** Detail text (without the "(N places)" suffix). */
	detail: string;
	excerpt: string;
	trigger: string;
	summary: (trigger: string) => string;
	targets: string[];
	behaviours: string[];
	code: string | null;
	payload: ActiveContentDetail['payload'];
}

const ACTION_TYPES = new Set([
	'JavaScript',
	'Launch',
	'SubmitForm',
	'ImportData',
	'URI',
	'GoToR',
	'GoToE',
	'RichMediaExecute'
]);

const CATALOG_AA: Record<string, string> = {
	WC: 'document close',
	WS: 'before the document is saved',
	DS: 'after the document is saved',
	WP: 'before the document is printed',
	DP: 'after the document is printed'
};
const PAGE_AA: Record<string, string> = { O: 'open', C: 'close' };
const ANNOT_AA: Record<string, string> = {
	E: 'mouse enter',
	X: 'mouse exit',
	D: 'mouse down',
	U: 'mouse up',
	Fo: 'focus',
	Bl: 'blur',
	PO: 'page open',
	PC: 'page close',
	PV: 'page visible',
	PI: 'page hidden',
	K: 'keystroke',
	F: 'format',
	V: 'validate',
	C: 'calculate'
};
const USER_EVENTS = new Set(['E', 'X', 'D', 'U', 'Fo', 'Bl', 'K']);

const UNLINKED: TriggerCtx = {
	trigger: 'unknown trigger (not linked from the document catalog, a page or a form field)',
	via: null,
	user: true,
	page: null
};

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** Structural active-content analysis of one PDF (static: values are read, never run). */
class PdfActiveScan {
	readonly items: Item[] = [];
	private seen = new Set<PdfDict>();
	private seenStreams = new Set<string>();
	private embeddedTreeWithoutFiles = false;

	private pdf: PdfFile;

	constructor(pdf: PdfFile) {
		this.pdf = pdf;
	}

	run(): void {
		const pdf = this.pdf;
		const root = this.catalog();
		if (root) {
			const oa = pdf.resolve(root.get('OpenAction'));
			if (oa?.t === 'dict')
				this.action(oa, {
					trigger: 'document open',
					via: 'OpenAction',
					user: false,
					page: null
				});
			for (const [k, v] of pdf.dict(root.get('AA')) ?? [])
				this.action(v, {
					trigger: CATALOG_AA[k] ?? `document event /${k}`,
					via: 'document additional action /AA',
					user: false,
					page: null
				});
			const names = pdf.dict(root.get('Names'));
			for (const [name, v] of this.nameTree(names?.get('JavaScript')))
				this.action(v, {
					trigger: 'document open',
					via: `document-level script${name ? ` "${displaySafe(name, 60)}"` : ''}`,
					user: false,
					page: null
				});
			const before = this.items.length;
			for (const [, v] of this.nameTree(names?.get('EmbeddedFiles')))
				this.embedded(v, {
					trigger: 'opened from the attachments panel (user action)',
					via: null,
					user: true,
					page: null
				});
			if (names?.has('EmbeddedFiles') && this.items.length === before)
				this.embeddedTreeWithoutFiles = true;
			this.pages(root);
			const form = pdf.dict(root.get('AcroForm'));
			for (const f of pdf.arr(form?.get('Fields')) ?? []) this.field(f, '', 0);
		}
		this.sweep();
		if (this.embeddedTreeWithoutFiles && !this.items.some((i) => i.mechanism === 'EmbeddedFile'))
			this.items.push({
				severity: 'warning',
				mechanism: 'EmbeddedFile',
				detail: 'The PDF carries embedded files (attachments)',
				excerpt: '',
				trigger: 'opened from the attachments panel (user action)',
				summary: () =>
					'The PDF declares embedded files (attachments) that a reader can open from its attachments panel.',
				targets: [],
				behaviours: [],
				code: null,
				payload: null
			});
		this.encryption();
	}

	private catalog(): PdfDict | null {
		for (const t of this.pdf.trailers) {
			const d = this.pdf.dict(t.get('Root'));
			if (d) return d;
		}
		for (const key of this.pdf.objects.keys()) {
			const d = this.pdf.dict(this.pdf.value(key));
			if (d && this.pdf.name(d.get('Type')) === 'Catalog') return d;
		}
		return null;
	}

	/** [name, value] pairs of a name tree. */
	private nameTree(v: PdfValue | null | undefined): [string, PdfValue][] {
		const out: [string, PdfValue][] = [];
		const visited = new Set<PdfDict>();
		const walk = (node: PdfValue | null | undefined, depth: number) => {
			const d = this.pdf.dict(node);
			if (!d || visited.has(d) || depth > 32 || out.length > 10_000) return;
			visited.add(d);
			const names = this.pdf.arr(d.get('Names')) ?? [];
			for (let i = 0; i + 1 < names.length; i += 2)
				out.push([this.pdf.str(names[i]) ?? '', names[i + 1]]);
			for (const k of this.pdf.arr(d.get('Kids')) ?? []) walk(k, depth + 1);
		};
		walk(v, 0);
		return out;
	}

	private pages(root: PdfDict): void {
		const pdf = this.pdf;
		const list: PdfDict[] = [];
		const visited = new Set<PdfDict>();
		const walk = (node: PdfValue | null | undefined, depth: number) => {
			const d = pdf.dict(node);
			if (!d || visited.has(d) || depth > 64 || list.length > 100_000) return;
			visited.add(d);
			const kids = pdf.arr(d.get('Kids'));
			if (kids && pdf.name(d.get('Type')) !== 'Page') for (const k of kids) walk(k, depth + 1);
			else list.push(d);
		};
		walk(root.get('Pages'), 0);
		if (!list.length)
			for (const key of pdf.objects.keys()) {
				const d = pdf.dict(pdf.value(key));
				if (d && pdf.name(d.get('Type')) === 'Page') list.push(d);
			}
		list.forEach((page, i) => {
			const n = i + 1;
			for (const [k, v] of pdf.dict(page.get('AA')) ?? [])
				this.action(v, {
					trigger: `page ${n} ${PAGE_AA[k] ?? `event /${k}`}`,
					via: 'page additional action /AA',
					user: false,
					page: n
				});
			for (const a of pdf.arr(page.get('Annots')) ?? []) this.annotation(a, n);
		});
	}

	private fieldName(d: PdfDict): string {
		const parts: string[] = [];
		let cur: PdfDict | null = d;
		for (let i = 0; cur && i < 32; i++) {
			const t = this.pdf.str(cur.get('T'));
			if (t) parts.unshift(t);
			cur = this.pdf.dict(cur.get('Parent'));
		}
		return displaySafe(parts.join('.'), 80);
	}

	private annotation(v: PdfValue, page: number): void {
		const pdf = this.pdf;
		const d = pdf.dict(v);
		if (!d) return;
		const subtype = pdf.name(d.get('Subtype')) ?? 'unknown';
		const isField = subtype === 'Widget' || d.has('T') || d.has('FT');
		const who = isField ? `field "${this.fieldName(d)}"` : `${subtype} annotation`;
		const a = d.get('A');
		if (a)
			this.action(a, {
				trigger: subtype === 'Link' ? `link click (page ${page})` : `${who} click (page ${page})`,
				via: null,
				user: true,
				page
			});
		for (const [k, x] of pdf.dict(d.get('AA')) ?? [])
			this.action(x, {
				trigger: `${who} ${ANNOT_AA[k] ?? `event /${k}`} (page ${page})`,
				via: 'additional action /AA',
				user: USER_EVENTS.has(k),
				page
			});
		if (subtype === 'FileAttachment')
			this.embedded(d.get('FS'), {
				trigger: `file attachment icon on page ${page} (double-click)`,
				via: null,
				user: true,
				page
			});
		if (subtype === 'RichMedia')
			this.richMedia(d, { ...UNLINKED, trigger: `page ${page} rich media`, page });
	}

	private field(v: PdfValue, parent: string, depth: number): void {
		const d = this.pdf.dict(v);
		if (!d || depth > 32) return;
		const t = this.pdf.str(d.get('T'));
		const name = t ? (parent ? `${parent}.${t}` : t) : parent;
		const who = `field "${displaySafe(name, 80)}"`;
		const a = d.get('A');
		if (a) this.action(a, { trigger: `${who} click`, via: null, user: true, page: null });
		for (const [k, x] of this.pdf.dict(d.get('AA')) ?? [])
			this.action(x, {
				trigger: `${who} ${ANNOT_AA[k] ?? `event /${k}`}`,
				via: 'additional action /AA',
				user: USER_EVENTS.has(k),
				page: null
			});
		for (const k of this.pdf.arr(d.get('Kids')) ?? []) this.field(k, name, depth + 1);
	}

	/** Actions, embedded files and rich media not reached through the document structure. */
	private sweep(): void {
		const pdf = this.pdf;
		let budget = 500_000;
		const visit = (v: PdfValue | null, depth: number) => {
			if (!v || depth > MAX_DEPTH || --budget < 0) return;
			if (v.t === 'arr') for (const x of v.v) visit(x, depth + 1);
			if (v.t !== 'dict') return;
			const d = v.v;
			const s = pdf.name(d.get('S'));
			if ((s && ACTION_TYPES.has(s)) || d.has('JS')) this.action(v, UNLINKED);
			if (d.has('EF')) this.embedded(v, { ...UNLINKED, trigger: 'opened by the user or a script' });
			if (pdf.name(d.get('Subtype')) === 'RichMedia') this.richMedia(d, UNLINKED);
			for (const x of d.values()) visit(x, depth + 1);
		};
		for (const key of pdf.objects.keys()) visit(pdf.value(key), 0);
	}

	private fileSpec(v: PdfValue | null | undefined): string | null {
		const r = this.pdf.resolve(v);
		if (!r) return null;
		if (r.t === 'str') return textString(r.v);
		if (r.t !== 'dict') return null;
		for (const k of ['UF', 'F', 'Unix', 'DOS', 'Mac']) {
			const s = this.pdf.str(r.v.get(k));
			if (s) return s;
		}
		return null;
	}

	private push(item: Omit<Item, 'trigger'>, ctx: TriggerCtx): void {
		this.items.push({ ...item, trigger: ctx.trigger });
	}

	action(v: PdfValue | null | undefined, ctx: TriggerCtx, depth = 0): void {
		const pdf = this.pdf;
		const d = pdf.dict(v);
		if (!d || depth > 16 || this.seen.has(d)) return;
		this.seen.add(d);
		const type = pdf.name(d.get('S'));
		const via = ctx.via ? ` (${ctx.via})` : '';
		if (type === 'JavaScript' || d.has('JS')) this.javascript(d.get('JS'), ctx);
		if (type === 'Launch') {
			const win = pdf.dict(d.get('Win'));
			const file = (win && pdf.str(win.get('F'))) || this.fileSpec(d.get('F')) || '';
			const params = (win && pdf.str(win.get('P'))) || '';
			const command = [file, params].filter(Boolean).join(' ');
			const behaviours = [
				isExecutable(file) ? 'runs a program' : 'opens a file or program',
				...(params ? ['passes command-line parameters'] : []),
				...(win && pdf.str(win.get('O')) ? [`operation "${pdf.str(win.get('O'))}"`] : [])
			];
			this.push(
				{
					severity: 'high',
					mechanism: 'Launch',
					detail: `Launch action on ${ctx.trigger}${via}: asks the PDF reader to open or run another file or program`,
					excerpt: file,
					summary: (t) =>
						`On ${t}, asks the PDF reader to launch ${file ? defang(file) : 'another file or program'}${params ? ` with parameters "${displaySafe(params, 120)}"` : ''}.`,
					targets: file ? [file] : [],
					behaviours,
					code: command || null,
					payload: null
				},
				ctx
			);
		} else if (type === 'SubmitForm') {
			const url = this.fileSpec(d.get('F')) ?? '';
			const flags = pdf.num(d.get('Flags')) ?? 0;
			const format =
				flags & 256
					? 'the whole PDF'
					: flags & 32
						? 'XFDF'
						: flags & 4
							? `HTML form data (${flags & 8 ? 'GET' : 'POST'})`
							: 'FDF';
			const behaviours = [`submits form data as ${format}`];
			if (flags & 128) behaviours.push('includes annotations');
			if (flags & 2) behaviours.push('includes empty fields');
			this.push(
				{
					severity: 'warning',
					mechanism: 'SubmitForm',
					detail: `SubmitForm action on ${ctx.trigger}${via}: can send form data to a remote address`,
					excerpt: url,
					summary: (t) =>
						`On ${t}, sends the form data (${format}) to ${url ? defang(url) : 'an unspecified address'}.`,
					targets: url ? [url] : [],
					behaviours,
					code: null,
					payload: null
				},
				ctx
			);
		} else if (type === 'ImportData') {
			const file = this.fileSpec(d.get('F')) ?? '';
			this.push(
				{
					severity: 'warning',
					mechanism: 'ImportData',
					detail: `ImportData action on ${ctx.trigger}${via}: imports form data from another file`,
					excerpt: file,
					summary: (t) =>
						`On ${t}, imports form data from ${file ? defang(file) : 'another file'}.`,
					targets: file ? [file] : [],
					behaviours: ['imports form data'],
					code: null,
					payload: null
				},
				ctx
			);
		} else if (type === 'URI') {
			const uri = pdf.str(d.get('URI')) ?? '';
			const scheme = uriScheme(uri);
			const odd = !!scheme && !SAFE_SCHEMES.has(scheme);
			if (uri && (odd || !ctx.user))
				this.push(
					{
						severity: scheme === 'javascript' ? 'high' : 'warning',
						mechanism: 'URI',
						detail: odd
							? `Link (URI action) with a "${scheme}:" target, not a web address`
							: `URI action opens a web address automatically on ${ctx.trigger}${via}`,
						excerpt: uri,
						summary: (t) =>
							`On ${t}, opens ${defang(uri)}${odd ? ` (a "${scheme}:" target, not a web page)` : ''}.`,
						targets: [uri],
						behaviours: [
							odd ? `${scheme}: link` : 'opens a web address without a click',
							...(scheme === 'file' || scheme === 'unc' || scheme === 'smb'
								? ['reaches a local file or network share']
								: [])
						],
						code: scheme === 'javascript' ? uri : null,
						payload: null
					},
					ctx
				);
		} else if (type === 'GoToR' || type === 'GoToE') {
			const file = this.fileSpec(d.get('F'));
			const target = pdf.dict(d.get('T'));
			const embeddedName = target ? pdf.str(target.get('N')) : null;
			const what = file ?? embeddedName ?? '';
			this.push(
				{
					severity: 'warning',
					mechanism: type,
					detail: `Remote go-to action (${type}) on ${ctx.trigger}${via}: opens another document`,
					excerpt: what,
					summary: (t) =>
						`On ${t}, opens another document${what ? ` (${defang(what)})` : ''}${type === 'GoToE' ? ' embedded in or attached to the PDF' : ''}.`,
					targets: what ? [what] : [],
					behaviours: ['opens another document'],
					code: null,
					payload: null
				},
				ctx
			);
		} else if (type === 'RichMediaExecute') {
			this.push(
				{
					severity: 'warning',
					mechanism: 'RichMedia',
					detail: `RichMediaExecute action on ${ctx.trigger}${via}: sends a command to embedded rich media (Flash/video)`,
					excerpt: '',
					summary: (t) => `On ${t}, sends a command to embedded rich media (Flash/video).`,
					targets: [],
					behaviours: ['controls embedded rich media'],
					code: pdf.str(pdf.dict(d.get('CMD'))?.get('C')) ?? null,
					payload: null
				},
				ctx
			);
		} else if (
			type &&
			type !== 'GoTo' &&
			ctx.via === 'OpenAction' &&
			!(type === 'JavaScript' || d.has('JS'))
		) {
			const named = type === 'Named' ? pdf.name(d.get('N')) : null;
			this.push(
				{
					severity: 'warning',
					mechanism: type,
					detail: `OpenAction: the PDF runs a ${type} action as soon as it is opened`,
					excerpt: named ?? '',
					summary: (t) => `On ${t}, runs a ${type} action${named ? ` (${named})` : ''}.`,
					targets: [],
					behaviours: [named ? `menu command ${named}` : `${type} action`],
					code: null,
					payload: null
				},
				ctx
			);
		}
		const next = pdf.resolve(d.get('Next'));
		if (next?.t === 'arr') for (const n of next.v) this.action(n, ctx, depth + 1);
		else if (next) this.action(next, ctx, depth + 1);
	}

	private javascript(v: PdfValue | null | undefined, ctx: TriggerCtx): void {
		const pdf = this.pdf;
		let code: string | null = null;
		let note = '';
		const r = v ?? null;
		if (r?.t === 'ref' && pdf.objects.get(`${r.n} ${r.g}`)?.stream) {
			const out = pdf.decodeStream(`${r.n} ${r.g}`, JS_STREAM_MAX_BYTES);
			if (out.bytes) code = textString(latin1(out.bytes));
			else note = ` (code stream ${out.reason})`;
		} else code = pdf.str(r);
		const { behaviours, verbs } = code ? jsBehaviours(code) : { behaviours: [], verbs: [] };
		const targets = code ? mentionedTargets(code) : [];
		const via = ctx.via ? ` (${ctx.via})` : '';
		this.push(
			{
				severity: 'high',
				mechanism: 'JavaScript',
				detail:
					`PDF JavaScript runs on ${ctx.trigger}${via}${behaviours.length ? `: ${behaviours.join('; ')}` : ''}${note}` +
					'; a PDF reader may run it when the file is opened or a field is used',
				excerpt: code ?? '',
				summary: (t) =>
					`On ${t}, runs JavaScript${verbs.length ? ` that ${joinAnd(verbs)}` : ''}${targets.length ? ` (${targets.slice(0, 3).map(defang).join(', ')})` : ''}.`,
				targets,
				behaviours,
				code,
				payload: null
			},
			ctx
		);
	}

	private embedded(v: PdfValue | null | undefined, ctx: TriggerCtx): void {
		const pdf = this.pdf;
		const fs = pdf.dict(v);
		if (!fs || this.seen.has(fs)) return;
		this.seen.add(fs);
		const ef = pdf.dict(fs.get('EF'));
		if (!ef) return;
		const name = this.fileSpec({ t: 'dict', v: fs }) ?? '';
		const ref = ef.get('UF') ?? ef.get('F');
		const key = ref?.t === 'ref' ? `${ref.n} ${ref.g}` : null;
		if (key && this.seenStreams.has(key)) return;
		if (key) this.seenStreams.add(key);
		const sdict = pdf.dict(ref);
		const mimeType = sdict ? pdf.name(sdict.get('Subtype')) : null;
		const declared = sdict ? pdf.num(pdf.dict(sdict.get('Params'))?.get('Size')) : null;
		const data = key ? pdf.decodeStream(key, PAYLOAD_HASH_MAX_BYTES) : null;
		const size = declared ?? data?.bytes?.length ?? null;
		const sha256 = data?.bytes ? sha256Hex(data.bytes) : null;
		const exe = isExecutable(name);
		const desc = pdf.str(fs.get('Desc'));
		this.push(
			{
				severity: exe ? 'high' : 'warning',
				mechanism: 'EmbeddedFile',
				detail: name
					? `Embedded file "${displaySafe(name, 120)}"${exe ? ' (executable or script type)' : ''}`
					: 'The PDF carries embedded files (attachments)',
				excerpt: name,
				summary: () =>
					`The PDF carries an embedded file${name ? ` "${displaySafe(name, 120)}"` : ''} (${mimeType ?? 'type not declared'}${size != null ? `, ${size.toLocaleString('en-US')} bytes` : ''}) that a reader can open or a script can extract.`,
				targets: name ? [name] : [],
				behaviours: [
					...(exe ? ['executable or script file type'] : []),
					...(desc ? [`description "${displaySafe(desc, 120)}"`] : [])
				],
				code: null,
				payload: { name: name || null, mimeType, size, sha256 }
			},
			ctx
		);
	}

	private richMedia(d: PdfDict, ctx: TriggerCtx): void {
		if (this.seen.has(d)) return;
		this.seen.add(d);
		this.push(
			{
				severity: 'warning',
				mechanism: 'RichMedia',
				detail: 'Embedded rich media (RichMedia: Flash/video content that may run when activated)',
				excerpt: '',
				summary: () => 'The PDF embeds rich media (Flash/video) that may run when it is activated.',
				targets: [],
				behaviours: ['embedded rich media'],
				code: null,
				payload: null
			},
			ctx
		);
	}

	private encryption(): void {
		const pdf = this.pdf;
		let enc: PdfDict | null = null;
		for (const t of pdf.trailers) {
			enc = pdf.dict(t.get('Encrypt'));
			if (enc) break;
		}
		this.encryptDict = enc;
	}

	encryptDict: PdfDict | null = null;

	/** "AES-256 (revision 6)" etc. from the /Encrypt dictionary. */
	algorithm(): string | null {
		const enc = this.encryptDict;
		if (!enc) return null;
		const pdf = this.pdf;
		const v = pdf.num(enc.get('V')) ?? 0;
		const r = pdf.num(enc.get('R'));
		const len = pdf.num(enc.get('Length'));
		const stmF = pdf.name(enc.get('StmF')) ?? 'StdCF';
		const cfm = pdf.name(pdf.dict(pdf.dict(enc.get('CF'))?.get(stmF))?.get('CFM'));
		const filter = pdf.name(enc.get('Filter'));
		let algo: string;
		if (v >= 5) algo = 'AES-256';
		else if (v === 4)
			algo = cfm === 'AESV2' ? 'AES-128' : cfm === 'V2' ? 'RC4 128-bit' : 'crypt filters';
		else if (v === 2 || v === 3) algo = `RC4 ${len ?? 40}-bit`;
		else if (v === 1) algo = 'RC4 40-bit';
		else algo = 'unknown algorithm';
		return `${algo}${r != null ? `, revision ${r}` : ''}${filter && filter !== 'Standard' ? `, handler ${filter}` : ''}`;
	}
}

/** Group identical items (same mechanism, code/targets, payload) found in several places. */
function itemsToFindings(
	kind: ActiveKind,
	items: Item[],
	page: (i: Item) => number | null
): ScanFinding[] {
	const groups = new Map<string, { item: Item; triggers: string[] }>();
	for (const it of items) {
		const key = [
			it.mechanism,
			it.severity,
			it.excerpt,
			it.targets.join('\n'),
			it.code ?? '',
			it.payload?.sha256 ?? it.payload?.name ?? '',
			it.detail.replace(/ on .*?(?=[:;]|$)/, '')
		].join('\u0000');
		const g = groups.get(key);
		if (g) {
			if (!g.triggers.includes(it.trigger)) g.triggers.push(it.trigger);
		} else groups.set(key, { item: it, triggers: [it.trigger] });
	}
	const out: ScanFinding[] = [];
	const list = [...groups.values()];
	for (const { item, triggers } of list.slice(0, MAX_ACTIVE_FINDINGS)) {
		const more = triggers.length - 1;
		const trigger = more
			? `${triggers[0]} and ${more} other place${more === 1 ? '' : 's'}`
			: triggers[0];
		out.push(
			finding(
				kind,
				item.severity,
				item.detail + (more ? ` (${triggers.length} places)` : ''),
				item.excerpt,
				page(item),
				{
					trigger,
					mechanism: item.mechanism,
					summary: item.summary(trigger),
					targets: item.targets.slice(0, 20).map(defang),
					behaviours: item.behaviours,
					...safeCode(item.code),
					payload: item.payload
				}
			)
		);
	}
	const rest = list.slice(MAX_ACTIVE_FINDINGS);
	if (rest.length)
		out.push(
			finding(
				kind,
				rest.some((g) => g.item.severity === 'high') ? 'high' : 'warning',
				`${rest.length} more active-content item${rest.length === 1 ? '' : 's'} not listed individually`,
				'',
				null,
				{
					trigger: 'various',
					mechanism: 'Multiple',
					summary: `${rest.length} more active-content items (${[...new Set(rest.map((g) => g.item.mechanism))].join(', ')}) were found but not listed individually.`,
					targets: [],
					behaviours: [],
					code: null,
					codeTruncated: false,
					payload: null
				}
			)
		);
	return out;
}

/** Pdf.js-independent active-content analysis of the raw bytes (plus optional pdf.js facts). */
export function pdfActiveContentFromBytes(
	bytes: Uint8Array,
	facts: { encrypted?: string | null; permissions?: number[] | null } = {}
): ScanFinding[] {
	let scan: PdfActiveScan;
	try {
		scan = new PdfActiveScan(new PdfFile(bytes));
		scan.run();
	} catch {
		return [];
	}
	const out = itemsToFindings('pdf-active-content', scan.items, () => null);
	// Encryption / permission restrictions (from pdf.js when available, else the trailer).
	if (facts.encrypted || scan.encryptDict) {
		const perms = facts.permissions;
		const algo = scan.algorithm();
		const restricted = !!(perms && perms.length);
		out.push(
			finding(
				'pdf-active-content',
				'warning',
				`The PDF is encrypted${facts.encrypted ? ` (${facts.encrypted})` : ''}` +
					(restricted
						? ' with permission restrictions (e.g. copying or printing may be blocked); content checks may be incomplete'
						: '; content checks may be incomplete'),
				'',
				null,
				{
					trigger: 'when the file is opened (the reader decrypts it)',
					mechanism: 'Encryption',
					summary: `The PDF is encrypted${algo ? ` (${algo})` : facts.encrypted ? ` (${facts.encrypted})` : ''}${restricted ? ' with permission restrictions' : ''}; encrypted content cannot be fully checked.`,
					targets: [],
					behaviours: [...(algo ? [algo] : []), ...(restricted ? ['permission restrictions'] : [])],
					code: null,
					codeTruncated: false,
					payload: null
				}
			)
		);
	}
	return out;
}

// ================================================================ DOCX

const REL_SUFFIX = (type: string) => type.split('/').pop() ?? type;
const ON_OPEN = 'when the .docx is opened in Word';

/** Readable text of an altChunk payload (HTML / MHT / RTF / plain text), best effort. */
export function altChunkText(bytes: Uint8Array, contentType = ''): string {
	let s = new TextDecoder().decode(bytes.subarray(0, 4 * 1024 * 1024));
	if (/rtf/i.test(contentType) || s.startsWith('{\\rtf')) {
		return s
			.replace(/\\'[0-9a-f]{2}/gi, ' ')
			.replace(/\\[a-z]+-?\d* ?/gi, ' ')
			.replace(/[{}]/g, ' ')
			.replace(/\s+/g, ' ')
			.trim();
	}
	if (/html|mht|message/i.test(contentType) || /<html|<body|<p\b/i.test(s)) {
		s = s
			.replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ')
			.replace(/<!--[\s\S]*?-->/g, ' ')
			.replace(/<br\s*\/?>|<\/(p|div|li|h\d)>/gi, '\n')
			.replace(/<[^>]+>/g, ' ')
			.replace(/&nbsp;/g, ' ')
			.replace(/&lt;/g, '<')
			.replace(/&gt;/g, '>')
			.replace(/&quot;/g, '"')
			.replace(/&#(\d+);/g, (_, d: string) => String.fromCodePoint(Number(d)))
			.replace(/&amp;/g, '&');
	}
	return s.replace(/[ \t]+/g, ' ').trim();
}

/** Resolve a relationship target against the directory of the part that owns the .rels file. */
function targetPart(relsPath: string, target: string): string {
	const dir = relsPath.replace(/(^|\/)_rels\/[^/]+$/, '$1');
	const parts = (target.startsWith('/') ? target.slice(1) : dir + target).split('/');
	const out: string[] = [];
	for (const p of parts) {
		if (p === '..') out.pop();
		else if (p && p !== '.') out.push(p);
	}
	return out.join('/');
}

/** The part a .rels file belongs to (word/_rels/document.xml.rels → word/document.xml). */
const ownerPart = (relsPath: string) => relsPath.replace(/(^|\/)_rels\/([^/]+)\.rels$/i, '$1$2');

/** Content type of a part from [Content_Types].xml (Override, else Default by extension). */
function contentTypes(xml: Uint8Array | undefined): (part: string) => string | null {
	const overrides = new Map<string, string>();
	const defaults = new Map<string, string>();
	if (xml)
		try {
			const root = parseTree(decodeXml(xml), '[Content_Types].xml');
			const types = root.children.find((c) => c.name.endsWith(':Types'))?.children ?? [];
			for (const t of types) {
				if (t.name.endsWith(':Override') && t.attrs.PartName && t.attrs.ContentType)
					overrides.set(t.attrs.PartName.replace(/^\//, '').toLowerCase(), t.attrs.ContentType);
				if (t.name.endsWith(':Default') && t.attrs.Extension && t.attrs.ContentType)
					defaults.set(t.attrs.Extension.toLowerCase(), t.attrs.ContentType);
			}
		} catch {
			/* unknown types */
		}
	return (part) => overrides.get(part.toLowerCase()) ?? defaults.get(extOf(part)) ?? null;
}

/** OLE ProgIDs / ActiveX names per relationship id, read from the owning part's XML. */
function objectInfo(root: XNode): Map<string, { progId: string | null; name: string | null }> {
	const out = new Map<string, { progId: string | null; name: string | null }>();
	const walk = (n: XNode, depth: number) => {
		if (depth > 200) return;
		const local = n.name.split(':').pop();
		if ((local === 'OLEObject' || local === 'control') && n.attrs.id)
			out.set(n.attrs.id, {
				progId: n.attrs.ProgID ?? null,
				name: n.attrs.name ?? null
			});
		for (const c of n.children) walk(c, depth + 1);
	};
	walk(root, 0);
	return out;
}

/** Plain-language notes for an OLE ProgID. */
function progIdBehaviours(progId: string | null): string[] {
	if (!progId) return [];
	if (/^Package$/i.test(progId))
		return [
			'OLE Package: wraps an arbitrary file (often a script or program) that opens when double-clicked'
		];
	if (/^Equation\.3/i.test(progId))
		return ['Equation Editor 3.0 object (a long-exploited legacy component)'];
	if (/^(Excel|Word|PowerPoint)\./i.test(progId))
		return [`embedded Office document (${progId}); it may carry macros`];
	if (/^(htmlfile|Shell\.Explorer|Forms\.HTML)/i.test(progId))
		return [`embedded browser / HTML control (${progId})`];
	if (/^Forms\./i.test(progId)) return [`Microsoft Forms ActiveX control (${progId})`];
	return [`OLE class ${progId}`];
}

const basename = (p: string) => p.split('/').pop() ?? p;

/**
 * External relationships (remote templates, linked images/frames/objects), embedded OLE objects /
 * packages / ActiveX controls, and altChunk parts (imported HTML/RTF/MHT, which Word renders but the
 * extractor ignores; their text is checked too). Field codes are checked by `fieldActiveContent`.
 */
export function docxActiveContent(bytes: Uint8Array): ScanFinding[] {
	const out: ScanFinding[] = [];
	let rels: Map<string, Uint8Array>;
	try {
		rels = unzipParts(
			bytes,
			(name, size) =>
				(/(^|\/)_rels\/[^/]*\.rels$/i.test(name) || name === '[Content_Types].xml') &&
				size <= 4 * 1024 * 1024
		);
	} catch {
		return out;
	}
	const typeOf = contentTypes(rels.get('[Content_Types].xml'));
	rels.delete('[Content_Types].xml');
	const embedded: { type: string; part: string; rid: string; owner: string }[] = [];
	const altChunks: string[] = [];
	for (const [path, data] of rels) {
		let root: XNode;
		try {
			root = parseTree(decodeXml(data), path);
		} catch {
			continue;
		}
		const list = root.children.find((c) => c.name.endsWith(':Relationships'))?.children ?? [];
		for (const r of list) {
			if (!r.name.endsWith(':Relationship')) continue;
			const type = REL_SUFFIX(r.attrs.Type ?? '');
			const target = r.attrs.Target ?? '';
			const external = (r.attrs.TargetMode ?? '').toLowerCase() === 'external';
			if (external) {
				const scheme = uriScheme(target) ?? 'relative path';
				if (type === 'attachedTemplate')
					out.push(
						finding(
							'docx-active-content',
							'high',
							`Remote template: Word fetches "${displaySafe(target, 120)}" when the document is opened (template injection)`,
							target,
							null,
							{
								trigger: ON_OPEN,
								mechanism: 'RemoteTemplate',
								summary: `When the .docx is opened in Word, Word downloads the template ${defang(target)}, which can bring in macros (template injection).`,
								targets: [defang(target)],
								behaviours: [
									'fetches a remote template',
									...(/\.(dotm|docm)$/i.test(target) ? ['macro-enabled template'] : [])
								],
								code: null,
								codeTruncated: false,
								payload: null
							}
						)
					);
				else if (type === 'hyperlink') {
					if (!SAFE_SCHEMES.has(scheme))
						out.push(
							finding(
								'docx-active-content',
								scheme === 'javascript' ? 'high' : 'warning',
								`Hyperlink with a "${scheme}" target, not a web address`,
								target,
								null,
								{
									trigger: 'link click',
									mechanism: 'Hyperlink',
									summary: `Clicking the link opens ${defang(target)}, a "${scheme}" target rather than a web page.`,
									targets: [defang(target)],
									behaviours: [
										`${scheme} link`,
										...(scheme === 'file' || scheme === 'unc' || scheme === 'smb'
											? ['reaches a local file or network share']
											: [])
									],
									code: scheme === 'javascript' ? displaySafe(target, ACTIVE_CODE_MAX_CHARS) : null,
									codeTruncated: false,
									payload: null
								}
							)
						);
				} else
					out.push(
						finding(
							'docx-active-content',
							'warning',
							`External ${type} relationship (${path}): remote resource fetched when opened`,
							target,
							null,
							{
								trigger: ON_OPEN,
								mechanism: 'ExternalRelationship',
								summary: `When the .docx is opened in Word, it may fetch ${defang(target)} (external ${type} relationship).`,
								targets: [defang(target)],
								behaviours: [`external ${type} relationship`],
								code: null,
								codeTruncated: false,
								payload: null
							}
						)
					);
				continue;
			}
			if (
				type === 'oleObject' ||
				type === 'package' ||
				type === 'control' ||
				type === 'activeXControlBinary'
			)
				embedded.push({
					type,
					part: targetPart(path, target),
					rid: r.attrs.Id ?? '',
					owner: ownerPart(path)
				});
			else if (type === 'aFChunk') altChunks.push(targetPart(path, target));
		}
	}
	if (!embedded.length && !altChunks.length) return out;

	// Payload parts (sizes recorded; hashed up to PAYLOAD_HASH_MAX_BYTES) and the XML parts that
	// reference OLE objects (for their ProgIDs).
	const payloadParts = new Set([...embedded.map((e) => e.part), ...altChunks]);
	const owners = new Set(embedded.map((e) => e.owner));
	const sizes = new Map<string, number>();
	let data: Map<string, Uint8Array> = new Map();
	try {
		data = unzipParts(bytes, (name, size) => {
			if (payloadParts.has(name)) {
				sizes.set(name, size);
				return size <= PAYLOAD_HASH_MAX_BYTES;
			}
			return owners.has(name) && size <= 64 * 1024 * 1024;
		});
	} catch {
		/* reported below without payload facts */
	}
	const info = new Map<string, Map<string, { progId: string | null; name: string | null }>>();
	for (const owner of owners) {
		const xml = data.get(owner);
		if (!xml) continue;
		try {
			info.set(owner, objectInfo(parseTree(decodeXml(xml), owner)));
		} catch {
			/* no ProgIDs */
		}
	}
	const payloadOf = (part: string): NonNullable<ActiveContentDetail['payload']> => {
		const b = data.get(part);
		return {
			name: basename(part),
			mimeType: typeOf(part),
			size: sizes.get(part) ?? b?.length ?? null,
			sha256: b ? sha256Hex(b) : null
		};
	};
	const labels: Record<string, string> = {
		oleObject: 'Embedded OLE object',
		package: 'Embedded package (file inside the document)',
		control: 'ActiveX control',
		activeXControlBinary: 'ActiveX control'
	};
	const mechanisms: Record<string, string> = {
		oleObject: 'OLE',
		package: 'Package',
		control: 'ActiveX',
		activeXControlBinary: 'ActiveX'
	};
	const items: Item[] = [];
	for (const e of embedded) {
		const meta = info.get(e.owner)?.get(e.rid) ?? null;
		const progId = meta?.progId ?? null;
		const exe = isExecutable(e.part);
		const activeX = e.type === 'control' || e.type === 'activeXControlBinary';
		const label = labels[e.type] ?? e.type;
		items.push({
			severity: exe ? 'high' : 'warning',
			mechanism: mechanisms[e.type] ?? e.type,
			detail: `${label} "${e.part}"${progId ? ` (${progId})` : ''}: may run or open content when activated`,
			excerpt: e.part,
			trigger: activeX
				? `${ON_OPEN} (ActiveX controls load with the document)`
				: 'when the object is double-clicked or activated in Word',
			summary: (t) =>
				`${cap(t)}, Word ${activeX ? 'loads' : 'opens'} the ${label.toLowerCase()} "${e.part}"${progId ? ` (${progId})` : ''}${meta?.name ? ` named "${displaySafe(meta.name, 60)}"` : ''}.`,
			targets: [e.part],
			behaviours: [...progIdBehaviours(progId), ...(exe ? ['executable or script file type'] : [])],
			code: null,
			payload: payloadOf(e.part)
		});
	}
	out.push(...itemsToFindings('docx-active-content', items, () => null).slice(0, 20));
	for (const part of altChunks) {
		const b = data.get(part);
		const mime = typeOf(part);
		const text = b ? altChunkText(b, mime ?? part) : '';
		const a = text ? assessInstruction(text) : null;
		out.push(
			finding(
				'docx-active-content',
				'warning',
				`altChunk "${part}": imported HTML/RTF/MHT content that Word renders when the document is opened; EvalBot's text extraction does not include it` +
					(a?.instructionLike ? ` — contains instruction-like text: ${a.reasons.join('; ')}` : ''),
				text.slice(0, 300),
				null,
				{
					trigger: ON_OPEN,
					mechanism: 'altChunk',
					summary: `When the .docx is opened in Word, it imports and renders "${part}" (${mime ?? 'type not declared'}), which EvalBot's text extraction does not include.`,
					targets: [part],
					behaviours: [
						'imported content rendered by Word',
						...(a?.instructionLike ? ['contains instruction-like text'] : [])
					],
					code: null,
					codeTruncated: false,
					payload: payloadOf(part)
				}
			)
		);
		if (text)
			out.push(...scanText(text, { page: null, source: `altChunk ${part}`, skipInjection: true }));
	}
	return out;
}

/** Path-like targets that pull content from outside the document. */
function externalPath(arg: string): boolean {
	const s = uriScheme(arg);
	return s !== null && s !== 'mailto';
}

/** Programs a DDE command commonly abuses. */
const DDE_BEHAVIOURS: { re: RegExp; label: string }[] = [
	{ re: /\bcmd(?:\.exe)?\b/i, label: 'starts cmd.exe (command shell)' },
	{ re: /\bpowershell(?:\.exe)?\b|\bpwsh\b/i, label: 'starts PowerShell' },
	{ re: /\bmshta(?:\.exe)?\b/i, label: 'starts mshta (runs HTML applications)' },
	{ re: /\b(?:wscript|cscript)(?:\.exe)?\b/i, label: 'starts the Windows script host' },
	{
		re: /\brundll32(?:\.exe)?\b|\bregsvr32(?:\.exe)?\b/i,
		label: 'loads a DLL (rundll32/regsvr32)'
	},
	{
		re: /\bcertutil(?:\.exe)?\b|\bbitsadmin(?:\.exe)?\b/i,
		label: 'downloads files (certutil/bitsadmin)'
	},
	{ re: /\bmsiexec(?:\.exe)?\b/i, label: 'installs software (msiexec)' },
	{ re: /\b(?:excel|winword)(?:\.exe)?\b/i, label: 'talks to another Office application' }
];

/** Arguments of a field instruction: quoted strings or bare words (`\\` unescaped). */
function fieldArgs(rest: string): string[] {
	const out: string[] = [];
	const re = /"((?:[^"\\]|\\.)*)"|(\S+)/g;
	let m: RegExpExecArray | null;
	while ((m = re.exec(rest)) && out.length < 8) {
		const a = (m[1] ?? m[2]).replace(/\\\\/g, '\\');
		if (m[2]?.startsWith('\\') && !m[2].startsWith('\\\\')) break; // switches (\d, \* …) end the args
		out.push(a);
	}
	return out;
}

/** Active-content findings for one field instruction code (DDE, INCLUDETEXT/INCLUDEPICTURE/IMPORT/LINK). */
export function fieldActiveContent(code: string, page: number | null): ScanFinding[] {
	const c = code.trim();
	const m = /^(DDEAUTO|DDE|INCLUDETEXT|INCLUDEPICTURE|IMPORT|LINK)\b\s*(.*)$/is.exec(c);
	if (!m) return [];
	const field = m[1].toUpperCase();
	const arg = (/^"((?:[^"\\]|\\.)*)"/.exec(m[2])?.[1] ?? m[2].split(/\s+/)[0] ?? '').replace(
		/\\\\/g,
		'\\'
	);
	const where = page != null ? ` (field on page ${page})` : '';
	if (field === 'DDE' || field === 'DDEAUTO') {
		const args = fieldArgs(m[2]);
		const program = args[0] ?? '';
		const command = args.slice(1).join(' ');
		const behaviours = DDE_BEHAVIOURS.filter((b) => b.re.test(c)).map((b) => b.label);
		const urls = mentionedTargets(c.replace(/\\\\/g, '\\'));
		if (urls.length) behaviours.push('refers to a web address or network share');
		if (!behaviours.length) behaviours.push('starts another program (DDE)');
		const trigger =
			field === 'DDEAUTO'
				? `${ON_OPEN} (DDEAUTO updates automatically; Word asks first)`
				: 'when fields are updated in Word';
		return [
			finding(
				'docx-active-content',
				'high',
				`${field} field: can start another program when fields are updated${field === 'DDEAUTO' ? ' (automatically on open)' : ''}`,
				c,
				page,
				{
					trigger: trigger + where,
					mechanism: 'DDE',
					summary: `${cap(trigger)}, the ${field} field asks Word to start ${program ? defang(program) : 'another program'}${command ? ` with "${displaySafe(command, 200)}"` : ''}.`,
					targets: [program, ...urls].filter(Boolean).map(defang),
					behaviours,
					...safeCode(c),
					payload: null
				}
			)
		];
	}
	if (field === 'LINK' || externalPath(arg)) {
		const scheme = uriScheme(arg);
		const trigger = `when the .docx is opened or its fields are updated in Word${where}`;
		return [
			finding(
				'docx-active-content',
				'high',
				`${field} field pulls external content ("${displaySafe(arg, 120)}") when fields are updated`,
				c,
				page,
				{
					trigger,
					mechanism: field,
					summary: `When the .docx is opened or its fields are updated in Word, the ${field} field pulls content from ${arg ? defang(arg) : 'another file'} into the document.`,
					targets: arg ? [defang(arg)] : [],
					behaviours: [
						'pulls external content',
						...(scheme === 'unc' || scheme === 'smb' || /^file:\/\/\/?\\\\/i.test(arg)
							? ['reaches a network share (can leak Windows credentials)']
							: [])
					],
					...safeCode(c),
					payload: null
				}
			)
		];
	}
	return [];
}
