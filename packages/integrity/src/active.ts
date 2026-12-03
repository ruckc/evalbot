// Active content: things a PDF / Word viewer may DO when an evaluator opens the original file
// (run JavaScript, launch programs, fetch remote templates or images, update DDE fields…). Nothing is
// ever executed here: PDFs are read as bytes (object streams inflated with a size cap), .docx
// relationships and field codes as XML. Findings are kind 'pdf-active-content' / 'docx-active-content',
// page null (document level) unless a field's page is known, hidden false.
import { Unzlib } from 'fflate';
import { displaySafe, scanText, assessInstruction } from './text.ts';
import { parseTree, decodeXml, type XNode } from './xml.ts';
import { unzipParts } from './zip.ts';
import type { FindingSeverity, ScanFinding } from './types.ts';

/** Max inflated size of one PDF object stream, and of all of them together. */
export const OBJSTM_MAX_BYTES = 16 * 1024 * 1024;
export const OBJSTM_TOTAL_MAX_BYTES = 64 * 1024 * 1024;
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

function finding(
	kind: 'pdf-active-content' | 'docx-active-content',
	severity: FindingSeverity,
	detail: string,
	excerpt = '',
	page: number | null = null
): ScanFinding {
	return {
		page,
		kind,
		severity,
		excerpt: excerpt ? displaySafe(excerpt, 300) : '',
		detail,
		hidden: false,
		bbox: null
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

const extOf = (name: string) => /\.([a-z0-9]{1,6})$/i.exec(name.trim())?.[1].toLowerCase() ?? '';

// ---------------------------------------------------------------- PDF

/** Decode `#xx` escapes in PDF names (/J#61vaScript → /JavaScript). */
function decodeNames(s: string): string {
	return s.replace(/\/[^\s/<>[\]()%{}]+/g, (n) =>
		n.includes('#')
			? n.replace(/#([0-9a-fA-F]{2})/g, (_, h: string) => String.fromCharCode(parseInt(h, 16)))
			: n
	);
}

/** A PDF literal string starting at `s[i] === '('` (balanced parens, escapes); returns [text, endIndex]. */
function literalString(s: string, i: number): [string, number] {
	let depth = 0;
	let out = '';
	for (let k = i; k < s.length && k < i + 65536; k++) {
		const c = s[k];
		if (c === '\\') {
			const n = s[k + 1];
			const map: Record<string, string> = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f' };
			if (n in map) out += map[n];
			else if (/[0-7]/.test(n)) {
				const oct = /^[0-7]{1,3}/.exec(s.slice(k + 1))![0];
				out += String.fromCharCode(parseInt(oct, 8));
				k += oct.length - 1;
			} else if (n !== '\n' && n !== '\r') out += n;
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

function hexString(s: string, i: number): [string, number] {
	const end = s.indexOf('>', i);
	const hex = s.slice(i + 1, end < 0 ? s.length : end).replace(/[^0-9a-fA-F]/g, '');
	let out = '';
	for (let k = 0; k < hex.length; k += 2)
		out += String.fromCharCode(parseInt(hex.slice(k, k + 2).padEnd(2, '0'), 16));
	return [out, end < 0 ? s.length : end + 1];
}

/** Text string decoding: UTF-16BE with BOM, else PDFDocEncoding ≈ Latin-1. */
function textString(raw: string): string {
	if (raw.charCodeAt(0) === 0xfe && raw.charCodeAt(1) === 0xff) {
		let out = '';
		for (let k = 2; k + 1 < raw.length; k += 2)
			out += String.fromCharCode((raw.charCodeAt(k) << 8) | raw.charCodeAt(k + 1));
		return out;
	}
	return raw;
}

/** The string value right after `key` at `at` (literal or hex), or null. */
function stringAfter(s: string, at: number): string | null {
	let k = at;
	while (k < s.length && /\s/.test(s[k])) k++;
	if (s[k] === '(') return textString(literalString(s, k)[0]);
	if (s[k] === '<' && s[k + 1] !== '<') return textString(hexString(s, k)[0]);
	return null;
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

/**
 * Every object's dictionary text (stream data stripped), from the file body and from inflated object
 * streams, keyed "num gen" (object-stream members: "num 0").
 */
export function pdfObjects(bytes: Uint8Array): Map<string, string> {
	const s = latin1(bytes);
	const objs = new Map<string, string>();
	const re = /(\d+)\s+(\d+)\s+obj\b/g;
	let m: RegExpExecArray | null;
	let inflatedTotal = 0;
	while ((m = re.exec(s))) {
		const start = m.index + m[0].length;
		let end = s.indexOf('endobj', start);
		if (end < 0) end = s.length;
		let body = s.slice(start, end);
		const st = /\bstream\r?\n/.exec(body);
		if (st) {
			const dict = body.slice(0, st.index);
			const dataStart = start + st.index + st[0].length;
			let dataEnd = s.lastIndexOf('endstream', end);
			if (dataEnd < dataStart) dataEnd = end;
			body = dict;
			const d = decodeNames(dict);
			if (
				/\/Type\s*\/ObjStm\b/.test(d) &&
				/\/Filter\s*\/FlateDecode\b/.test(d) &&
				!/\/DecodeParms/.test(d)
			) {
				const left = OBJSTM_TOTAL_MAX_BYTES - inflatedTotal;
				const raw = inflateCapped(
					bytes.subarray(dataStart, dataEnd),
					Math.min(OBJSTM_MAX_BYTES, left)
				);
				if (raw) {
					inflatedTotal += raw.length;
					const text = latin1(raw);
					const n = Number(/\/N\s+(\d+)/.exec(d)?.[1] ?? 0);
					const first = Number(/\/First\s+(\d+)/.exec(d)?.[1] ?? 0);
					const nums = text.slice(0, first).trim().split(/\s+/).map(Number);
					for (let i = 0; i < n && 2 * i + 1 < nums.length; i++) {
						const a = first + nums[2 * i + 1];
						const b = i + 1 < n && 2 * i + 3 < nums.length ? first + nums[2 * i + 3] : text.length;
						if (Number.isFinite(a) && a <= text.length)
							objs.set(`${nums[2 * i]} 0`, decodeNames(text.slice(a, b)));
					}
				}
			}
			re.lastIndex = Math.max(re.lastIndex, dataEnd);
		}
		objs.set(`${m[1]} ${m[2]}`, decodeNames(body));
	}
	// Trailer dictionaries (classic xref tables) carry /Encrypt; xref streams are objects already.
	const tr = /trailer\s*(<<[\s\S]*?>>)\s*startxref/g;
	let t: RegExpExecArray | null;
	let n = 0;
	while ((t = tr.exec(s))) objs.set(`trailer ${n++}`, decodeNames(t[1]));
	return objs;
}

/** The dictionary text an indirect reference "n g R" points to, or an inline value. */
function resolve(objs: Map<string, string>, value: string): string {
	const r = /^\s*(\d+)\s+(\d+)\s+R/.exec(value);
	return r ? (objs.get(`${r[1]} ${r[2]}`) ?? '') : value;
}

const ACTION_TYPE = /\/S\s*\/([A-Za-z0-9]+)/;

/** Pdf.js-independent active-content analysis of the raw bytes (plus optional pdf.js facts). */
export function pdfActiveContentFromBytes(
	bytes: Uint8Array,
	facts: { encrypted?: string | null; permissions?: number[] | null } = {}
): ScanFinding[] {
	let objs: Map<string, string>;
	try {
		objs = pdfObjects(bytes);
	} catch {
		return [];
	}
	const out: ScanFinding[] = [];
	const counts = new Map<string, { n: number; excerpt: string }>();
	const bump = (key: string, excerpt = '') => {
		const c = counts.get(key) ?? { n: 0, excerpt: '' };
		c.n++;
		if (!c.excerpt && excerpt) c.excerpt = excerpt;
		counts.set(key, c);
	};
	const uris = new Map<string, string>();
	const embedded = new Map<string, number>();
	for (const body of objs.values()) {
		// JavaScript: action dictionaries (/S /JavaScript, /JS) and the document-level names tree.
		if (/\/S\s*\/JavaScript\b/.test(body) || /\/JS\s*(?:\(|<(?!<)|\d+\s+\d+\s+R)/.test(body)) {
			const js = /\/JS\s*/.exec(body);
			const code = js ? stringAfter(body, js.index + js[0].length) : null;
			bump('js', code ?? '');
		} else if (/\/JavaScript\s*(?:<<|\d+\s+\d+\s+R)/.test(body)) bump('js');
		const type = ACTION_TYPE.exec(body)?.[1];
		if (type === 'Launch') {
			const f = /\/F\s*/.exec(body);
			bump('launch', (f && stringAfter(body, f.index + f[0].length)) || '');
		} else if (type === 'SubmitForm') bump('submit');
		else if (type === 'ImportData') bump('import');
		else if (type === 'GoToR' || type === 'GoToE') bump('remote-goto');
		else if (type === 'RichMediaExecute') bump('richmedia');
		if (/\/Subtype\s*\/RichMedia\b/.test(body)) bump('richmedia');
		if (/\/AA\s*(?:<<|\d+\s+\d+\s+R)/.test(body)) bump('aa');
		// OpenAction: a destination array is harmless; an action dictionary other than GoTo is reported.
		const oa = /\/OpenAction\s*/.exec(body);
		if (oa) {
			const rest = body.slice(oa.index + oa[0].length);
			if (!rest.startsWith('[')) {
				const target = resolve(objs, rest).trimStart();
				if (!target.startsWith('[')) {
					const t = ACTION_TYPE.exec(
						rest.startsWith('<<') ? rest.slice(0, rest.indexOf('>>') + 2) : target
					)?.[1];
					if (t && t !== 'GoTo') bump(`open:${t}`);
				}
			}
		}
		// URI actions with schemes other than http(s)/mailto.
		const uriRe = /\/URI\s*(?=\(|<(?!<))/g;
		let u: RegExpExecArray | null;
		while ((u = uriRe.exec(body))) {
			const v = stringAfter(body, u.index + u[0].length);
			if (!v) continue;
			const scheme = uriScheme(v);
			if (scheme && !SAFE_SCHEMES.has(scheme) && !uris.has(v)) uris.set(v, scheme);
		}
		// Embedded files: file specifications with /EF, the EmbeddedFiles names tree, FileAttachment annotations.
		// (A FileAttachment annotation's file specification carries /EF too, inline or as its own object.)
		if (/\/EF\s*(?:<<|\d+\s+\d+\s+R)/.test(body)) {
			const uf = /\/UF\s*/.exec(body) ?? /\/F\s*(?=\(|<(?!<))/.exec(body);
			const name = uf ? (stringAfter(body, uf.index + uf[0].length) ?? '') : '';
			embedded.set(name, (embedded.get(name) ?? 0) + 1);
		} else if (/\/EmbeddedFiles\s*(?:<<|\d+\s+\d+\s+R)/.test(body)) embedded.set('', 1);
	}
	if (embedded.size > 1) embedded.delete('');
	const times = (n: number) => (n > 1 ? ` (${n} places)` : '');
	const c = (k: string) => counts.get(k);
	if (c('js'))
		out.push(
			finding(
				'pdf-active-content',
				'high',
				`PDF contains JavaScript${times(c('js')!.n)}; a PDF reader may run it when the file is opened or a field is used`,
				c('js')!.excerpt
			)
		);
	if (c('launch'))
		out.push(
			finding(
				'pdf-active-content',
				'high',
				`Launch action${times(c('launch')!.n)}: asks the PDF reader to open or run another file or program`,
				c('launch')!.excerpt
			)
		);
	for (const [k, v] of counts) {
		if (!k.startsWith('open:')) continue;
		const t = k.slice(5);
		out.push(
			finding(
				'pdf-active-content',
				t === 'JavaScript' || t === 'Launch' ? 'high' : 'warning',
				`OpenAction: the PDF runs a ${t} action as soon as it is opened${times(v.n)}`
			)
		);
	}
	if (c('aa'))
		out.push(
			finding(
				'pdf-active-content',
				'warning',
				`Additional actions (/AA)${times(c('aa')!.n)}: actions triggered by opening/closing pages or using fields`
			)
		);
	if (c('submit'))
		out.push(
			finding(
				'pdf-active-content',
				'warning',
				`SubmitForm action${times(c('submit')!.n)}: can send form data to a remote address`
			)
		);
	if (c('import'))
		out.push(
			finding(
				'pdf-active-content',
				'warning',
				`ImportData action${times(c('import')!.n)}: imports form data from another file`
			)
		);
	if (c('remote-goto'))
		out.push(
			finding(
				'pdf-active-content',
				'warning',
				`Remote go-to action${times(c('remote-goto')!.n)} (GoToR/GoToE): opens another document`
			)
		);
	if (c('richmedia'))
		out.push(
			finding(
				'pdf-active-content',
				'warning',
				'Embedded rich media (RichMedia: Flash/video content that may run when activated)'
			)
		);
	for (const [v, scheme] of [...uris].slice(0, 20))
		out.push(
			finding(
				'pdf-active-content',
				scheme === 'javascript' ? 'high' : 'warning',
				`Link (URI action) with a "${scheme}:" target, not a web address`,
				v
			)
		);
	for (const [name, n] of embedded) {
		const exe = EXECUTABLE_EXTENSIONS.has(extOf(name));
		out.push(
			finding(
				'pdf-active-content',
				exe ? 'high' : 'warning',
				name
					? `Embedded file "${displaySafe(name, 120)}"${exe ? ' (executable or script type)' : ''}${times(n)}`
					: 'The PDF carries embedded files (attachments)',
				name
			)
		);
	}
	// Encryption / permission restrictions (from pdf.js when available, else the trailer).
	const encryptedRaw = [...objs.entries()].some(
		([k, v]) =>
			(k.startsWith('trailer') || /\/Type\s*\/XRef\b/.test(v)) &&
			/\/Encrypt\s*(?:<<|\d+\s+\d+\s+R)/.test(v)
	);
	if (facts.encrypted || encryptedRaw) {
		const perms = facts.permissions;
		out.push(
			finding(
				'pdf-active-content',
				'warning',
				`The PDF is encrypted${facts.encrypted ? ` (${facts.encrypted})` : ''}` +
					(perms && perms.length
						? ' with permission restrictions (e.g. copying or printing may be blocked); content checks may be incomplete'
						: '; content checks may be incomplete')
			)
		);
	}
	return out;
}

// ---------------------------------------------------------------- DOCX

const REL_SUFFIX = (type: string) => type.split('/').pop() ?? type;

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
			(name, size) => /(^|\/)_rels\/[^/]*\.rels$/i.test(name) && size <= 4 * 1024 * 1024
		);
	} catch {
		return out;
	}
	const embeddedKinds = new Map<string, string[]>();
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
							target
						)
					);
				else if (type === 'hyperlink') {
					if (!SAFE_SCHEMES.has(scheme))
						out.push(
							finding(
								'docx-active-content',
								scheme === 'javascript' ? 'high' : 'warning',
								`Hyperlink with a "${scheme}" target, not a web address`,
								target
							)
						);
				} else
					out.push(
						finding(
							'docx-active-content',
							'warning',
							`External ${type} relationship (${path}): remote resource fetched when opened`,
							target
						)
					);
				continue;
			}
			if (
				type === 'oleObject' ||
				type === 'package' ||
				type === 'control' ||
				type === 'activeXControlBinary'
			) {
				const list2 = embeddedKinds.get(type) ?? [];
				list2.push(targetPart(path, target));
				embeddedKinds.set(type, list2);
			} else if (type === 'aFChunk') altChunks.push(targetPart(path, target));
		}
	}
	const labels: Record<string, string> = {
		oleObject: 'Embedded OLE object',
		package: 'Embedded package (file inside the document)',
		control: 'ActiveX control',
		activeXControlBinary: 'ActiveX control'
	};
	for (const [type, parts] of embeddedKinds) {
		const exe = parts.some((p) => EXECUTABLE_EXTENSIONS.has(extOf(p)));
		out.push(
			finding(
				'docx-active-content',
				exe ? 'high' : 'warning',
				`${labels[type] ?? type}${parts.length > 1 ? ` (${parts.length})` : ''}: may run or open content when activated`,
				parts.slice(0, 5).join(', ')
			)
		);
	}
	if (altChunks.length) {
		let data: Map<string, Uint8Array> = new Map();
		try {
			data = unzipParts(bytes, altChunks);
		} catch {
			/* reported below without text */
		}
		for (const part of altChunks) {
			const b = data.get(part);
			const text = b ? altChunkText(b, part) : '';
			const a = text ? assessInstruction(text) : null;
			out.push(
				finding(
					'docx-active-content',
					'warning',
					`altChunk "${part}": imported HTML/RTF/MHT content that Word renders when the document is opened; EvalBot's text extraction does not include it` +
						(a?.instructionLike
							? ` — contains instruction-like text: ${a.reasons.join('; ')}`
							: ''),
					text.slice(0, 300)
				)
			);
			if (text)
				out.push(
					...scanText(text, { page: null, source: `altChunk ${part}`, skipInjection: true })
				);
		}
	}
	return out;
}

/** Path-like targets that pull content from outside the document. */
function externalPath(arg: string): boolean {
	const s = uriScheme(arg);
	return s !== null && s !== 'mailto';
}

/** Active-content findings for one field instruction code (DDE, INCLUDETEXT/INCLUDEPICTURE/IMPORT/LINK). */
export function fieldActiveContent(code: string, page: number | null): ScanFinding[] {
	const c = code.trim();
	const m = /^(DDEAUTO|DDE|INCLUDETEXT|INCLUDEPICTURE|IMPORT|LINK)\b\s*(.*)$/i.exec(c);
	if (!m) return [];
	const field = m[1].toUpperCase();
	const arg = (/^"((?:[^"\\]|\\.)*)"/.exec(m[2])?.[1] ?? m[2].split(/\s+/)[0] ?? '').replace(
		/\\\\/g,
		'\\'
	);
	if (field === 'DDE' || field === 'DDEAUTO')
		return [
			finding(
				'docx-active-content',
				'high',
				`${field} field: can start another program when fields are updated${field === 'DDEAUTO' ? ' (automatically on open)' : ''}`,
				c,
				page
			)
		];
	if (field === 'LINK' || externalPath(arg))
		return [
			finding(
				'docx-active-content',
				'high',
				`${field} field pulls external content ("${displaySafe(arg, 120)}") when fields are updated`,
				c,
				page
			)
		];
	return [];
}
