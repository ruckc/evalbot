// Integrity scanner: hidden / AI-targeted content in submissions (see README.md in this folder).
// Pure: no database, no filesystem. Callers store findings and choose the judge-facing text.
export { scanPdf } from './pdf.ts';
export { scanDocx } from './docx.ts';
export { dedupeFindings, SCANNER_VERSION, verdict, type ScanVerdict } from './findings.ts';
export {
	DocxError,
	extractDocx,
	type DocxExtract,
	// Extractor internals, exported for the app's extractor specs.
	estimatedPages,
	parseXml
} from './docx-extract.ts';
export { ZipError, zipLimits, type ZipLimits } from './zip.ts';
export {
	DEFAULT_PARSE_LIMITS,
	extractFileText,
	extractPdfPages,
	ParseLimitError,
	scanFile,
	type ExtractedText,
	type ParseLimits
} from './parse.ts';
export {
	ACTIVE_CODE_MAX_CHARS,
	altChunkText,
	defang,
	docxActiveContent,
	EXECUTABLE_EXTENSIONS,
	fieldActiveContent,
	jsBehaviours,
	pdfActiveContentFromBytes,
	uriScheme
} from './active.ts';
export {
	FINGERPRINT_LENGTH,
	findingFingerprint,
	normalizeFingerprintText,
	sha256Hex,
	withFingerprints,
	type FingerprintInput
} from './fingerprint.ts';
export { scanName } from './names.ts';
export type { ParseMessage, ParseRequest } from './worker.ts';
export {
	assessInstruction,
	despace,
	displaySafe,
	INJECTION_PATTERNS,
	INJECTION_THRESHOLD,
	scoreInstructionLike,
	type InjectionCategory,
	type InjectionPattern,
	type InstructionMatch,
	sanitizeForJudge,
	scanText,
	variationPayloads,
	type InstructionAssessment
} from './text.ts';
export {
	candidateText,
	overlapsHidden,
	type CandidatePart,
	type CandidateText
} from './candidate.ts';
export {
	chunkForScreening,
	locateSpan,
	maskForScreening,
	SCREENING_CHUNK_CHARS,
	SCREENING_OVERLAP_CHARS,
	type ScreeningChunk
} from './screening.ts';
export {
	activeFlags,
	type AcceptedFindings,
	FLAGGED_PASSAGE_WRAPPER,
	flaggedPassage,
	isSegmentAccepted,
	segmentFingerprint,
	withoutAcceptedSegments,
	annotateHidden,
	type FlaggedSpan,
	judgeText,
	locateQuote,
	quoteHitsHidden,
	removedMarker,
	type QuoteLocation
} from './judge.ts';
export type {
	ActiveContentDetail,
	DocumentFinding,
	FindingKind,
	FindingSeverity,
	HiddenTextPolicy,
	IntegritySummary,
	FindingBox,
	HiddenSegment,
	ScanFinding,
	ScannedPage,
	ScanResult,
	TextContext
} from './types.ts';

import type { IntegritySummary } from './types.ts';
import type { ScanFinding } from './types.ts';

/** Summary counts for a submission from its files' findings (scannedAt = when the last file was scanned). */
export function summarize(
	documentId: string,
	results: { findings: ScanFinding[]; hiddenChars: number; scannerVersion: string }[],
	scannedAt: string | null
): IntegritySummary {
	const all = results.flatMap((r) => r.findings);
	return {
		documentId,
		findings: all.length,
		high: all.filter((f) => f.severity === 'high').length,
		warning: all.filter((f) => f.severity === 'warning').length,
		info: all.filter((f) => f.severity === 'info').length,
		hiddenChars: results.reduce((a, r) => a + r.hiddenChars, 0),
		scannedAt,
		scannerVersion: results[0]?.scannerVersion ?? null
	};
}
