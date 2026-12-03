// Zip package reading for the DOCX scanner: inflate only named parts with zip-bomb guards (declared
// sizes, compression ratio, entry count, encrypted entries) checked before anything is inflated, and
// Word package sniffing (a .docx is a zip; an encrypted one is an OLE compound file).
// Kept in sync with EvalBot's upload reader (src/lib/server/zip.ts), whose limits it shares.
import { unzipSync } from 'fflate';

export interface ZipLimits {
	/** Max entries (files + directories) in the archive. */
	maxEntries: number;
	/** Max document (PDF/.docx) entries ingested. */
	maxPdfs: number;
	/** Max total declared uncompressed size of the entries ingested. */
	maxTotalBytes: number;
	/** Max declared uncompressed size of one entry (larger entries are skipped). */
	maxEntryBytes: number;
	/** Max compression ratio (uncompressed / compressed) for entries larger than ratioMinBytes. */
	maxRatio: number;
	ratioMinBytes: number;
}

const MiB = 1024 * 1024;

function envNum(name: string, fallback: number): number {
	const v = Number(process.env[name]);
	return Number.isFinite(v) && v > 0 ? v : fallback;
}

/** Limits, overridable with EVALBOT_MAX_ZIP_* env vars (read at call time). */
export function zipLimits(): ZipLimits {
	return {
		maxEntries: envNum('EVALBOT_MAX_ZIP_ENTRIES', 500),
		maxPdfs: envNum('EVALBOT_MAX_ZIP_PDFS', 200),
		maxTotalBytes: envNum('EVALBOT_MAX_ZIP_BYTES', 2 * 1024 * MiB),
		maxEntryBytes: envNum('EVALBOT_MAX_ZIP_ENTRY_BYTES', 512 * MiB),
		maxRatio: envNum('EVALBOT_MAX_ZIP_RATIO', 200),
		ratioMinBytes: envNum('EVALBOT_ZIP_RATIO_MIN_BYTES', 10 * MiB)
	};
}

/** A fatal problem with the archive as a whole (corrupt, over limits, suspected zip bomb). */
export class ZipError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'ZipError';
	}
}

/** Local file header `PK\x03\x04`, or an empty archive's end record `PK\x05\x06`. */
export function isZipBytes(bytes: Uint8Array): boolean {
	return (
		bytes.length >= 4 &&
		bytes[0] === 0x50 &&
		bytes[1] === 0x4b &&
		((bytes[2] === 3 && bytes[3] === 4) || (bytes[2] === 5 && bytes[3] === 6))
	);
}

/** OLE compound file magic (legacy .doc, and password-protected/IRM Office files). */
export function isCfbBytes(bytes: Uint8Array): boolean {
	const magic = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
	return bytes.length >= 8 && magic.every((b, i) => bytes[i] === b);
}

/** Does the buffer contain `text` encoded as UTF-16LE (compound-file directory entry names)? */
function containsUtf16(bytes: Uint8Array, text: string): boolean {
	const needle = new Uint8Array(text.length * 2);
	for (let i = 0; i < text.length; i++) needle[i * 2] = text.charCodeAt(i);
	outer: for (let i = 0; i + needle.length <= bytes.length; i++) {
		if (bytes[i] !== needle[0]) continue;
		for (let k = 1; k < needle.length; k++) if (bytes[i + k] !== needle[k]) continue outer;
		return true;
	}
	return false;
}

export const WORD_MAIN =
	'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml';
export const WORD_TEMPLATE_MAIN =
	'application/vnd.openxmlformats-officedocument.wordprocessingml.template.main+xml';
const WORD_MACRO_MAINS = [
	'application/vnd.ms-word.document.macroEnabled.main+xml',
	'application/vnd.ms-word.template.macroEnabledTemplate.main+xml'
];

/**
 * What kind of Word file the bytes are:
 * - 'docx': an OOXML package whose [Content_Types].xml declares a wordprocessingml main part;
 * - 'docm': a macro-enabled Word package;
 * - 'encrypted': an OLE compound file holding an EncryptedPackage (password-protected / IRM .docx);
 * - 'legacy-doc': any other OLE compound file (Word 97–2003 .doc and friends);
 * - null: not a Word file (e.g. a plain .zip, a PDF).
 * Only [Content_Types].xml is inflated (bounded to 1 MiB).
 */
export function sniffWord(bytes: Uint8Array): 'docx' | 'docm' | 'encrypted' | 'legacy-doc' | null {
	if (isCfbBytes(bytes))
		return containsUtf16(bytes, 'EncryptedPackage') ? 'encrypted' : 'legacy-doc';
	if (!isZipBytes(bytes)) return null;
	let types: Uint8Array | undefined;
	try {
		types = unzipSync(bytes, {
			filter: (f) =>
				f.name === '[Content_Types].xml' &&
				f.originalSize <= MiB &&
				(f.compression === 0 || f.compression === 8)
		})['[Content_Types].xml'];
	} catch {
		return null;
	}
	if (!types) return null;
	const xml = new TextDecoder().decode(types);
	const declared = (ct: string) => xml.includes(`"${ct}"`) || xml.includes(`'${ct}'`);
	if (WORD_MACRO_MAINS.some(declared)) return 'docm';
	if (declared(WORD_MAIN) || declared(WORD_TEMPLATE_MAIN)) return 'docx';
	return null;
}

export const DOCM_REASON = "macro-enabled documents aren't accepted; save as .docx";
export const LEGACY_DOC_REASON = 'legacy .doc — save as .docx or PDF';
export const ENCRYPTED_DOCX_REASON =
	'password-protected .docx — remove the password (or protection) and upload again';

const u16 = (d: Uint8Array, o: number) => d[o] | (d[o + 1] << 8);
const u32 = (d: Uint8Array, o: number) =>
	(d[o] | (d[o + 1] << 8) | (d[o + 2] << 16) | (d[o + 3] << 24)) >>> 0;

/**
 * General-purpose bit flags of every central-directory entry, in directory order (the order fflate's
 * filter is called in). Mirrors fflate's end-of-central-directory lookup, including zip64.
 */
export function centralDirectoryFlags(d: Uint8Array): number[] {
	let e = d.length - 22;
	if (e < 0) throw new ZipError('Not a valid .zip file (too short)');
	for (; u32(d, e) !== 0x06054b50; --e) {
		if (e <= 0 || d.length - e > 65558)
			throw new ZipError('Not a valid .zip file (no end of central directory)');
	}
	let count = u16(d, e + 10);
	let offset = u32(d, e + 16);
	if (e >= 20 && u32(d, e - 20) === 0x07064b50) {
		const ze = u32(d, e - 12);
		if (ze + 56 <= d.length && u32(d, ze) === 0x06064b50) {
			count = u32(d, ze + 32); // low 32 bits suffice for any sane archive
			offset = u32(d, ze + 48);
		}
	}
	const flags: number[] = [];
	let o = offset;
	for (let i = 0; i < count; i++) {
		if (o + 46 > d.length || u32(d, o) !== 0x02014b50)
			throw new ZipError('Not a valid .zip file (corrupt central directory)');
		flags.push(u16(d, o + 8));
		o += 46 + u16(d, o + 28) + u16(d, o + 30) + u16(d, o + 32);
	}
	return flags;
}

function formatBytes(n: number): string {
	if (n >= 1024 * MiB) return `${+(n / (1024 * MiB)).toFixed(1)} GiB`;
	return `${+(n / MiB).toFixed(1)} MiB`;
}

/**
 * Inflate only the named parts of a zip package (e.g. a .docx) — or the parts a predicate selects
 * (name, declared uncompressed size) — with the same guards as EvalBot's upload reader:
 * entry count, encrypted entries, compression method, per-entry size, total size and compression
 * ratio are checked on the declared sizes before anything is inflated. Missing parts are absent from
 * the result. Throws ZipError for a corrupt package or an exceeded limit.
 */
export function unzipParts(
	bytes: Uint8Array,
	names: Iterable<string> | ((name: string, size: number) => boolean),
	limits: ZipLimits = zipLimits()
): Map<string, Uint8Array> {
	const set = typeof names === 'function' ? null : new Set(names);
	const picked = new Set<string>();
	const want = {
		has: (name: string) => picked.has(name),
		pick: (name: string, size: number) =>
			(set ? set.has(name) : (names as (n: string, s: number) => boolean)(name, size)) &&
			!!picked.add(name)
	};
	const flags = centralDirectoryFlags(bytes);
	if (flags.length > limits.maxEntries)
		throw new ZipError(
			`The package has ${flags.length} entries; the limit is ${limits.maxEntries} (EVALBOT_MAX_ZIP_ENTRIES).`
		);
	let index = 0;
	let total = 0;
	let files: Record<string, Uint8Array>;
	try {
		files = unzipSync(bytes, {
			filter(info) {
				const i = index++;
				if (!want.pick(info.name, info.originalSize)) return false;
				if ((flags[i] ?? 0) & 1) throw new ZipError(`"${info.name}" is encrypted`);
				if (info.compression !== 0 && info.compression !== 8)
					throw new ZipError(`"${info.name}" uses an unsupported compression method`);
				if (info.originalSize > limits.maxEntryBytes)
					throw new ZipError(
						`"${info.name}" is larger than ${formatBytes(limits.maxEntryBytes)} uncompressed`
					);
				if (
					info.originalSize > limits.ratioMinBytes &&
					(info.size === 0 || info.originalSize / info.size > limits.maxRatio)
				)
					throw new ZipError(
						`Rejected: "${info.name}" claims a compression ratio above ${limits.maxRatio}:1 (possible zip bomb).`
					);
				total += info.originalSize;
				if (total > limits.maxTotalBytes)
					throw new ZipError(
						`The package exceeds ${formatBytes(limits.maxTotalBytes)} uncompressed (EVALBOT_MAX_ZIP_BYTES).`
					);
				return true;
			}
		});
	} catch (e) {
		if (e instanceof ZipError) throw e;
		throw new ZipError(`Could not read the package: ${e instanceof Error ? e.message : String(e)}`);
	}
	return new Map(Object.entries(files).filter(([k]) => want.has(k)));
}
