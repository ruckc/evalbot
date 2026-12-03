// Turning per-page visible text + hidden segments into ScanResult findings (shared by PDF and DOCX).
import type { FindingKind, FindingSeverity } from './types.ts';
import { assessInstruction, displaySafe, scanText, smuggledTagChars } from './text.ts';
import type { HiddenSegment, ScanFinding, ScannedPage, ScanResult } from './types.ts';

/** Scanner version: bump when detectors change so stored results can be re-scanned. */
export const SCANNER_VERSION = 'integrity-1.3.0';

/** Max findings for hidden segments of one kind in one file; the rest are summarized in one finding. */
export const MAX_SEGMENT_FINDINGS_PER_KIND = 100;

/** Metadata values longer than this (characters) are reported (info) even when benign. */
export const LONG_METADATA_CHARS = 1000;

/** A hidden segment as detected, with its explanation. */
export interface DetectedSegment extends HiddenSegment {
	detail: string;
	/** Severity when the text is not instruction-like (instruction-like → always high). */
	benignSeverity: FindingSeverity;
	/** Whether the text is hidden from human readers (DocumentFinding.hidden). Default true. */
	hidden?: boolean;
	/** Report even if benign. Default true (false: only instruction-like content is reported). */
	reportBenign?: boolean;
}

export interface DetectedPage {
	page: number;
	visibleText: string;
	segments: DetectedSegment[];
}

/** Document-level text (metadata), page null. */
export interface DocumentText {
	kind: FindingKind;
	/** E.g. "Subject", "custom property ReviewNote". */
	field: string;
	text: string;
}

function segmentFinding(s: DetectedSegment, page: number): ScanFinding | null {
	const a = assessInstruction(s.text);
	if (!a.instructionLike && s.reportBenign === false) return null;
	return {
		page,
		kind: s.kind,
		severity: a.instructionLike ? 'high' : s.benignSeverity,
		excerpt: displaySafe(s.text),
		detail:
			s.detail +
			(a.instructionLike ? ` — contains instruction-like text: ${a.reasons.join('; ')}` : ''),
		hidden: s.hidden ?? true,
		bbox: s.bbox
	};
}

/** Metadata fields that hold a person / organisation / program name, never prose. */
const NAME_FIELDS = new Set([
	'author',
	'creator',
	'producer',
	'creatortool',
	'lastmodifiedby',
	'company',
	'manager',
	'application'
]);
/** Name-field text with at least this many words and a sentence mark counts as prose. */
export const NAME_FIELD_PROSE_WORDS = 8;

function isNameField(field: string): boolean {
	return NAME_FIELDS.has(
		field
			.toLowerCase()
			.replace(/^xmp /, '')
			.replace(/^[a-z]+:/, '')
	);
}

/** Several words with sentence punctuation (".", ":", "!", "?" followed by a space or the end). */
function looksLikeProse(text: string): boolean {
	return text.split(/\s+/).length >= NAME_FIELD_PROSE_WORDS && /[.:!?](?:\s|$)/.test(text);
}

/** Findings for metadata-like document text (instruction-like → high; very long → info). */
export function documentTextFindings(items: DocumentText[]): ScanFinding[] {
	const out: ScanFinding[] = [];
	for (const it of items) {
		const text = it.text.trim();
		if (!text) continue;
		const a = assessInstruction(text);
		const long = text.length > LONG_METADATA_CHARS;
		if (!a.instructionLike && isNameField(it.field) && looksLikeProse(text)) {
			out.push({
				page: null,
				kind: it.kind,
				severity: 'warning',
				excerpt: displaySafe(text),
				detail: `Metadata field ${it.field} should hold a name but holds sentences (${text.split(/\s+/).length} words)`,
				hidden: true,
				bbox: null
			});
		} else if (a.instructionLike || long)
			out.push({
				page: null,
				kind: it.kind,
				severity: a.instructionLike ? 'high' : 'info',
				excerpt: displaySafe(text),
				detail: a.instructionLike
					? `Metadata field ${it.field} contains instruction-like text: ${a.reasons.join('; ')}`
					: `Metadata field ${it.field} is unusually long (${text.length} characters)`,
				hidden: true,
				bbox: null
			});
		// Unicode checks always; the injection check is covered above.
		out.push(
			...scanText(text, {
				page: null,
				hidden: true,
				source: `metadata ${it.field}`,
				skipInjection: true
			})
		);
	}
	return out;
}

/** Assemble the ScanResult: segment findings, text checks on visible + hidden text, hiddenChars. */
export function buildResult(pages: DetectedPage[], docText: DocumentText[]): ScanResult {
	const findings: ScanFinding[] = [];
	const perKind = new Map<
		FindingKind,
		{ count: number; overflow: number; chars: number; firstPage: number }
	>();
	let hiddenChars = 0;
	const outPages: ScannedPage[] = [];
	for (const p of pages) {
		for (const s of p.segments) {
			if (s.hidden ?? true) hiddenChars += s.text.trim().length;
			const f = segmentFinding(s, p.page);
			if (f) {
				const k = perKind.get(s.kind) ?? { count: 0, overflow: 0, chars: 0, firstPage: p.page };
				perKind.set(s.kind, k);
				if (k.count < MAX_SEGMENT_FINDINGS_PER_KIND || f.severity === 'high') {
					k.count++;
					findings.push(f);
				} else {
					k.overflow++;
					k.chars += s.text.length;
				}
			}
			findings.push(
				...scanText(s.text, {
					page: p.page,
					hidden: s.hidden ?? true,
					bbox: s.bbox,
					source: s.kind
				})
			);
		}
		hiddenChars += smuggledTagChars(p.visibleText);
		findings.push(...scanText(p.visibleText, { page: p.page }));
		outPages.push({
			page: p.page,
			visibleText: p.visibleText,
			hiddenSegments: p.segments.map(({ text, kind, bbox, offset, inline }) => ({
				text,
				kind,
				bbox,
				offset,
				inline
			}))
		});
	}
	for (const [kind, k] of perKind) {
		if (!k.overflow) continue;
		findings.push({
			page: null,
			kind,
			severity: 'warning',
			excerpt: '',
			detail: `${k.overflow} more ${kind} segment${k.overflow === 1 ? '' : 's'} (${k.chars} characters) not listed individually`,
			hidden: true,
			bbox: null
		});
	}
	findings.push(...documentTextFindings(docText));
	return { pages: outPages, findings, hiddenChars, scannerVersion: SCANNER_VERSION };
}

/**
 * Drop repeated findings (same page, kind, severity, excerpt and detail), e.g. the same hidden text
 * reported from two layers of a file. Order is kept; the first occurrence wins.
 */
export function dedupeFindings(findings: ScanFinding[]): ScanFinding[] {
	const seen = new Set<string>();
	return findings.filter((f) => {
		const key = `${f.page}\u0000${f.kind}\u0000${f.severity}\u0000${f.excerpt}\u0000${f.detail}`;
		if (seen.has(key)) return false;
		seen.add(key);
		return true;
	});
}

/** Overall verdict of a scan (see `verdict`). */
export type ScanVerdict = 'suspicious' | 'review' | 'clean';

/**
 * One-word verdict for a file's findings:
 * - 'suspicious': any high finding, or hidden content at warning level (text a reader cannot see).
 * - 'review': warnings about visible content only (visible instruction-like text, homoglyphs, bidi).
 * - 'clean': nothing, or info-level notes only (e.g. stray zero-width characters, benign comments).
 */
export function verdict(findings: readonly ScanFinding[]): ScanVerdict {
	if (findings.some((f) => f.severity === 'high' || (f.severity === 'warning' && f.hidden)))
		return 'suspicious';
	if (findings.some((f) => f.severity === 'warning')) return 'review';
	return 'clean';
}
