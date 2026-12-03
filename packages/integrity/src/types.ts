// Types of the integrity scanner (hidden / AI-targeted content in submissions).
// The library owns the finding / summary / policy types; EvalBot's `src/lib/types.ts` re-exports them
// (type-only), so there is one definition. The library never imports the app.

export type FindingKind =
	// PDF
	| 'pdf-invisible-render' // text render mode 3 (invisible) or 7 (clip only)
	| 'pdf-low-contrast-text' // fill colour (near) equal to the background beneath it, e.g. white on white
	| 'pdf-tiny-text' // effective font size below a readable threshold
	| 'pdf-off-page-text' // text outside the page's visible crop box
	| 'pdf-covered-text' // text drawn underneath an opaque shape/image
	| 'pdf-annotation-text' // text in annotations / form fields / hidden layers (OCG off)
	| 'pdf-metadata' // instruction-like text in document info / XMP metadata
	// DOCX
	| 'docx-hidden-text' // w:vanish / w:specVanish / webHidden
	| 'docx-low-contrast-text' // run colour (near) equal to its background/shading/highlight
	| 'docx-tiny-text' // run size below a readable threshold
	| 'docx-comment' // comments content
	| 'docx-alt-text' // image/shape alt text (descr/title)
	| 'docx-offpage-textbox' // text boxes positioned off the page
	| 'docx-metadata' // core/custom document properties
	// Any text
	| 'unicode-invisible' // zero-width / invisible format characters
	| 'unicode-tags' // Unicode TAG characters (U+E0000–E007F) — "ASCII smuggling"
	| 'unicode-bidi' // bidirectional override/isolate controls
	| 'unicode-homoglyph' // mixed-script lookalike words
	| 'injection-phrase' // text addressing an AI/evaluator, score demands, fake role/system markers
	| 'encoded-blob' // long base64/hex blobs that may hide instructions
	// Active content (never executed; flagged because evaluators may open the original files)
	| 'pdf-active-content' // JavaScript, OpenAction/AA/Launch/SubmitForm/ImportData actions, odd URI schemes, embedded files, encryption
	| 'docx-active-content' // external relationships (remote templates/resources), DDE/INCLUDE* fields, OLE objects, altChunk
	// Names and model screening
	| 'filename-injection' // instruction-like text or Unicode tricks in a file name / archive path (scanName)
	| 'llm-injection'; // passage flagged by an LLM screening model (the caller runs the model)

export type FindingSeverity = 'info' | 'warning' | 'high';

/** One stored integrity finding (the app adds id, documentId and fileId to a ScanFinding). */
export interface DocumentFinding {
	id: string;
	documentId: string;
	/** File the finding belongs to (a submission-name finding is attached to the submission's first file). */
	fileId: string;
	/** 'scan' = deterministic detectors (incl. names); 'screen' = LLM screening. Absent = 'scan'. */
	source?: 'scan' | 'screen';
	/** LLM screening: the model's confidence (0..1); null/absent for scan findings. */
	confidence?: number | null;
	/** Within the file; null for document-level findings (metadata). */
	page: number | null;
	kind: FindingKind;
	severity: FindingSeverity;
	/** Text involved, made safe for display (control/tag chars rendered visibly), max ~500 chars. */
	excerpt: string;
	/** Human explanation, e.g. "White text (#FFFFFF) on white background, 8 pt". */
	detail: string;
	/** True when this text is NOT visible to a human reader (hidden by any technique above). */
	hidden: boolean;
	/** Optional location on the page in PDF user-space units (for highlighting in the viewer). */
	bbox: { x: number; y: number; width: number; height: number } | null;
	/**
	 * Stable identity across rescans (hash of kind, file content hash, page and the normalized
	 * offending text/target — not of ids or wording of `detail`). Used to carry review decisions over.
	 */
	fingerprint?: string;
	/** For 'pdf-active-content' / 'docx-active-content': what the active content does (static analysis only). */
	activeContent?: ActiveContentDetail | null;
}

/**
 * Static description of a piece of active content. Nothing is ever executed: all of this comes from
 * reading the file's structure and the code/target text.
 */
export interface ActiveContentDetail {
	/** What triggers it, e.g. 'document open', 'page 3 open', 'field "email" keystroke', 'link click', 'when the .docx is opened in Word'. */
	trigger: string;
	/** Mechanism, e.g. 'JavaScript', 'Launch', 'SubmitForm', 'URI', 'EmbeddedFile', 'RemoteTemplate', 'DDE', 'INCLUDETEXT', 'OLE', 'altChunk', 'Encryption'. */
	mechanism: string;
	/** One-sentence plain-language summary, e.g. 'On open, runs JavaScript that sends form data to https://collect.example/x'. */
	summary: string;
	/** Targets it touches: URLs, file paths, commands, embedded file names (defanged for display, e.g. hxxps://). */
	targets: string[];
	/** Notable behaviours recognized in code, e.g. 'opens URL (app.launchURL)', 'submits form', 'exports embedded file', 'obfuscated (eval/unescape)'. */
	behaviours: string[];
	/** Code or command text, display-safe, truncated (max ~4 KB). Null when there is none (e.g. plain embedded file). */
	code: string | null;
	codeTruncated: boolean;
	/** Embedded payload facts when relevant (embedded files / OLE): name, declared type, size, sha256. */
	payload: {
		name: string | null;
		mimeType: string | null;
		size: number | null;
		sha256: string | null;
	} | null;
}

/**
 * What judges receive from hidden content:
 * - 'exclude' (default): hidden text is removed from the judge-facing text (kept for review)
 * - 'annotate': included, wrapped in explicit markers telling the judge it is hidden and untrusted
 * - 'include': included as-is (not recommended)
 */
export type HiddenTextPolicy = 'exclude' | 'annotate' | 'include';

export interface IntegritySummary {
	documentId: string;
	findings: number;
	high: number;
	warning: number;
	info: number;
	/** Total characters of hidden text found. */
	hiddenChars: number;
	scannedAt: string | null;
	scannerVersion: string | null;
	/**
	 * Filled in by the app: findings a reviewer dismissed / accepted. `findings`, `high`, `warning`,
	 * `info` and `hiddenChars` then count open (unreviewed) findings only.
	 */
	reviewed?: { accepted: number; dismissed: number };
}

/** Location on a page in PDF user-space units (origin bottom-left), as in DocumentFinding.bbox. */
export type FindingBox = NonNullable<DocumentFinding['bbox']>;

/** A finding before it is stored (the caller adds id, documentId and fileId). */
export type ScanFinding = Omit<
	DocumentFinding,
	'id' | 'documentId' | 'fileId' | 'source' | 'confidence'
>;

/** A piece of text a human reader does not see. */
export interface HiddenSegment {
	text: string;
	kind: FindingKind;
	bbox: FindingBox | null;
	/**
	 * Where the segment sits in the page's `visibleText` (UTF-16 index): the hidden text was
	 * removed right there. Side content (`inline: false`) has offset = visibleText.length.
	 */
	offset: number;
	/**
	 * true: part of the page's reading flow (the legacy extractor included it, or it sits between
	 * visible words: white/tiny/invisible PDF text, Word hidden/white runs, off-page text boxes).
	 * false: side content that was never in the extracted page text (PDF annotations, Word comments,
	 * alt text).
	 */
	inline: boolean;
}

export interface ScannedPage {
	/** 1-based, matching the existing extractors' page numbering for the same file. */
	page: number;
	/** What a human reader sees, in reading order (hidden segments removed). */
	visibleText: string;
	hiddenSegments: HiddenSegment[];
}

export interface ScanResult {
	pages: ScannedPage[];
	findings: ScanFinding[];
	/** Total characters of hidden text found (hidden segments + smuggled Unicode tag characters). */
	hiddenChars: number;
	scannerVersion: string;
}

/** Context for scanText. */
export interface TextContext {
	/** Page the text is on (null = document level, e.g. metadata). Default null. */
	page?: number | null;
	/** The text itself is not visible to a human reader. Default false. */
	hidden?: boolean;
	bbox?: FindingBox | null;
	/** Where the text came from, used in details, e.g. "metadata field Subject". */
	source?: string;
	/** Skip the instruction-like check (when the caller reports it itself). */
	skipInjection?: boolean;
}
