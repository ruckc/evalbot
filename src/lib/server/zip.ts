// Reading uploaded .zip archives: PDFs and Word (.docx) files, with skip reasons and zip-bomb guards.
// Also sniffs Word packages (a .docx is itself a zip; an encrypted one is an OLE compound file).
// Entry names are only ever used for display/sorting — never as filesystem paths.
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

export type IngestKind = 'pdf' | 'docx';

export interface ZipPdf {
	/** Path inside the archive ('/'-separated, control characters removed). */
	path: string;
	bytes: Uint8Array;
	kind: IngestKind;
}

export interface SkippedEntry {
	path: string;
	reason: string;
}

export interface ZipScan {
	/** PDF and .docx entries in natural path order. */
	pdfs: ZipPdf[];
	skipped: SkippedEntry[];
}

/** PDF magic within the first 1 KiB (as pdf.js tolerates leading junk). */
/**
 * PDF magic `%PDF-` at offset 0, tolerating only a leading UTF-8 BOM and/or whitespace. (Never "anywhere
 * in the first KiB": a zip with stored entries has `%PDF-` near its start.)
 */
export function isPdfBytes(bytes: Uint8Array): boolean {
	if (isZipBytes(bytes)) return false;
	let i = 0;
	if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) i = 3;
	while (
		i < bytes.length &&
		i < 1024 &&
		(bytes[i] === 0x20 || (bytes[i] >= 0x09 && bytes[i] <= 0x0d))
	)
		i++;
	const magic = [0x25, 0x50, 0x44, 0x46, 0x2d]; // %PDF-
	return magic.every((b, k) => bytes[i + k] === b);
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

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

/** Natural ("Volume 2" < "Volume 10"), case-insensitive comparison; ties broken by code point. */
export function naturalCompare(a: string, b: string): number {
	return collator.compare(a, b) || (a < b ? -1 : a > b ? 1 : 0);
}

export function basename(path: string): string {
	const parts = path.split('/').filter(Boolean);
	return parts.at(-1) ?? path;
}

export function extensionOf(name: string): string {
	const base = basename(name);
	const i = base.lastIndexOf('.');
	return i > 0 ? base.slice(i + 1).toLowerCase() : '';
}

/** Display-safe entry path: '/' separators, no control characters. */
export function cleanEntryPath(name: string): string {
	// eslint-disable-next-line no-control-regex
	return name.replace(/\\/g, '/').replace(/[\u0000-\u001f\u007f]/g, '');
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

/** Why a .docx entry's bytes can't be ingested, or null if it is a Word package. */
export function docxBytesProblem(bytes: Uint8Array): string | null {
	switch (sniffWord(bytes)) {
		case 'docx':
			return null;
		case 'docm':
			return DOCM_REASON;
		case 'encrypted':
			return ENCRYPTED_DOCX_REASON;
		case 'legacy-doc':
			return LEGACY_DOC_REASON;
		default:
			return 'not a valid .docx (not a Word document package)';
	}
}

const ARCHIVE_EXTS = new Set(['zip', '7z', 'rar', 'tar', 'gz', 'tgz', 'bz2', 'xz', 'zst', 'cab']);
const SYSTEM_FILES = new Set(['thumbs.db', 'desktop.ini', '.ds_store', 'ehthumbs.db']);

/** Ingestible kind for a file name's extension (pdf / docx), else null. */
export function ingestKindOf(path: string): IngestKind | null {
	const ext = extensionOf(path);
	return ext === 'pdf' || ext === 'docx' ? ext : null;
}

/** Why a (non-directory) entry is not a candidate PDF/.docx, or null if it is one. */
export function skipReason(path: string): string | null {
	const segments = path.split('/').filter(Boolean);
	if (segments[0] === '__MACOSX') return 'macOS metadata (__MACOSX), not part of the submission';
	const base = segments.at(-1) ?? '';
	if (
		segments.some((s) => s.startsWith('.')) ||
		SYSTEM_FILES.has(base.toLowerCase()) ||
		base.startsWith('~$')
	)
		return 'hidden or system file';
	const ext = extensionOf(base);
	if (ext === 'pdf' || ext === 'docx') return null;
	if (ext === 'docm' || ext === 'dotm') return DOCM_REASON;
	if (ext === 'doc') return LEGACY_DOC_REASON;
	if (ARCHIVE_EXTS.has(ext))
		return `nested archive (.${ext}) — extract it and upload its files instead`;
	if (!ext) return 'no file extension; only PDF and .docx files are supported';
	return `.${ext} files aren't supported; export to PDF`;
}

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
 * Read the PDFs and .docx files of a .zip. Directories are ignored; every other entry that is not ingested is listed
 * in `skipped` with a reason. Declared sizes are checked before anything is inflated (fflate's
 * filter), and inflation is bounded by the declared size. Throws ZipError for a corrupt archive or
 * when a limit is exceeded (too many entries/PDFs, too large in total, suspicious compression ratio).
 */
export function readZip(bytes: Uint8Array, limits: ZipLimits = zipLimits()): ZipScan {
	const flags = centralDirectoryFlags(bytes);
	if (flags.length > limits.maxEntries)
		throw new ZipError(
			`The .zip has ${flags.length} entries; the limit is ${limits.maxEntries} (EVALBOT_MAX_ZIP_ENTRIES).`
		);
	const skipped: SkippedEntry[] = [];
	const wanted = new Map<string, string>(); // raw entry name → cleaned path
	const seen = new Set<string>();
	let index = 0;
	let pdfCount = 0;
	let total = 0;
	let files: Record<string, Uint8Array>;
	try {
		files = unzipSync(bytes, {
			filter(info) {
				const i = index++;
				const path = cleanEntryPath(info.name);
				if (info.name.endsWith('/') || info.name.endsWith('\\')) return false; // directory
				const reason = skipReason(path);
				if (reason) {
					skipped.push({ path, reason });
					return false;
				}
				if ((flags[i] ?? 0) & 1) {
					skipped.push({
						path,
						reason: 'encrypted (password-protected) entries are not supported'
					});
					return false;
				}
				if (seen.has(info.name)) {
					skipped.push({ path, reason: 'duplicate entry name in the archive' });
					return false;
				}
				seen.add(info.name);
				if (info.compression !== 0 && info.compression !== 8) {
					skipped.push({ path, reason: `unsupported compression method (${info.compression})` });
					return false;
				}
				if (info.originalSize > limits.maxEntryBytes) {
					skipped.push({
						path,
						reason: `larger than the per-file limit of ${formatBytes(limits.maxEntryBytes)}`
					});
					return false;
				}
				if (
					info.originalSize > limits.ratioMinBytes &&
					(info.size === 0 || info.originalSize / info.size > limits.maxRatio)
				)
					throw new ZipError(
						`Rejected: "${path}" claims a compression ratio above ${limits.maxRatio}:1 (possible zip bomb).`
					);
				if (++pdfCount > limits.maxPdfs)
					throw new ZipError(
						`The .zip has more than ${limits.maxPdfs} PDF/.docx files (EVALBOT_MAX_ZIP_PDFS).`
					);
				total += info.originalSize;
				if (total > limits.maxTotalBytes)
					throw new ZipError(
						`The files in the .zip exceed ${formatBytes(limits.maxTotalBytes)} uncompressed (EVALBOT_MAX_ZIP_BYTES).`
					);
				wanted.set(info.name, path);
				return true;
			}
		});
	} catch (e) {
		if (e instanceof ZipError) throw e;
		throw new ZipError(`Could not read the .zip: ${e instanceof Error ? e.message : String(e)}`);
	}
	const pdfs: ZipPdf[] = [];
	for (const [raw, path] of wanted) {
		const data = files[raw];
		if (ingestKindOf(path) === 'docx') {
			const problem = data ? docxBytesProblem(data) : 'empty entry';
			if (problem) skipped.push({ path, reason: problem });
			else pdfs.push({ path, bytes: data, kind: 'docx' });
			continue;
		}
		if (!data || !isPdfBytes(data)) {
			skipped.push({ path, reason: 'not a valid PDF (no %PDF- header)' });
			continue;
		}
		pdfs.push({ path, bytes: data, kind: 'pdf' });
	}
	pdfs.sort((a, b) => naturalCompare(a.path, b.path));
	return { pdfs, skipped };
}

/**
 * Inflate only the named parts of a zip package (e.g. a .docx), with the same guards as readZip:
 * entry count, encrypted entries, compression method, per-entry size, total size and compression
 * ratio are checked on the declared sizes before anything is inflated. Missing parts are absent from
 * the result. Throws ZipError for a corrupt package or an exceeded limit.
 */
export function unzipParts(
	bytes: Uint8Array,
	names: Iterable<string>,
	limits: ZipLimits = zipLimits()
): Map<string, Uint8Array> {
	const want = new Set(names);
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
				if (!want.has(info.name)) return false;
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
