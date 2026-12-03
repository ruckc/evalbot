// Document-integrity helpers: human-readable finding names, severity ordering and the summary text
// shown on a submission's integrity badge.

import type { Intent } from '@ruckc/truss-ui';
import type {
	AppSettings,
	DocumentFinding,
	EvalDocument,
	FindingKind,
	FindingSeverity,
	Grade,
	HiddenTextPolicy,
	IntegritySettings,
	IntegritySummary
} from '#lib/types';

const FINDING_LABELS: Record<FindingKind, string> = {
	'pdf-invisible-render': 'Invisible text (PDF)',
	'pdf-low-contrast-text': 'Text matching its background (PDF)',
	'pdf-tiny-text': 'Microscopic text (PDF)',
	'pdf-off-page-text': 'Text outside the page (PDF)',
	'pdf-covered-text': 'Text covered by a shape or image (PDF)',
	'pdf-annotation-text': 'Hidden annotation / layer text (PDF)',
	'pdf-metadata': 'Suspicious metadata (PDF)',
	'docx-hidden-text': 'Hidden text (Word)',
	'docx-low-contrast-text': 'Text matching its background (Word)',
	'docx-tiny-text': 'Microscopic text (Word)',
	'docx-comment': 'Comment (Word)',
	'docx-alt-text': 'Image alt text (Word)',
	'docx-offpage-textbox': 'Text box outside the page (Word)',
	'docx-metadata': 'Suspicious properties (Word)',
	'unicode-invisible': 'Invisible characters',
	'unicode-tags': 'Hidden Unicode tag characters',
	'unicode-bidi': 'Text-direction override characters',
	'unicode-homoglyph': 'Look-alike letters (homoglyphs)',
	'injection-phrase': 'Instructions aimed at an AI',
	'encoded-blob': 'Encoded data block',
	'pdf-active-content': 'Active content (PDF)',
	'docx-active-content': 'Active content (Word)',
	'filename-injection': 'Suspicious file name',
	'llm-injection': 'Flagged by AI screening'
};

/** Human-readable name of a finding kind (unknown kinds are shown as-is). */
export function findingLabel(kind: FindingKind): string {
	return (FINDING_LABELS as Record<string, string>)[kind] ?? kind;
}

export const SEVERITY_ORDER: FindingSeverity[] = ['high', 'warning', 'info'];

export const SEVERITY: Record<FindingSeverity, { label: string; intent: Intent; plural: string }> =
	{
		high: { label: 'High', intent: 'danger', plural: 'High severity' },
		warning: { label: 'Warning', intent: 'warning', plural: 'Warnings' },
		info: { label: 'Info', intent: 'neutral', plural: 'Informational' }
	};

/** Worst severity in a summary, or null when there are no findings. */
export function worstSeverity(s: IntegritySummary | null | undefined): FindingSeverity | null {
	if (!s) return null;
	if (s.high > 0) return 'high';
	if (s.warning > 0) return 'warning';
	if (s.info > 0 || s.findings > 0) return 'info';
	return null;
}

const plural = (n: number, w: string, p = `${w}s`) => `${n} ${n === 1 ? w : p}`;

/** Screening status as one word/mark for the badge tooltip. */
export function screeningMark(d: Pick<EvalDocument, 'screening'>): string {
	switch (d.screening?.status) {
		case 'done':
			return 'screened ✓';
		case 'queued':
			return 'screening queued';
		case 'running':
			return 'screening…';
		case 'error':
			return 'screening failed';
		default:
			return 'not screened';
	}
}

/** "3 findings (1 high, 2 warnings) · 412 chars of hidden text · screened ✓" */
export function integrityTooltip(d: Pick<EvalDocument, 'integrity' | 'screening'>): string {
	const s = d.integrity;
	if (!s) return `Not scanned yet · ${screeningMark(d)}`;
	const parts: string[] = [];
	if (s.findings === 0) parts.push('No findings');
	else {
		const sub = [
			s.high ? `${s.high} high` : null,
			s.warning ? plural(s.warning, 'warning') : null,
			s.info ? `${s.info} info` : null
		].filter(Boolean);
		parts.push(`${plural(s.findings, 'finding')}${sub.length ? ` (${sub.join(', ')})` : ''}`);
	}
	parts.push(`${s.hiddenChars.toLocaleString('en')} chars of hidden text`);
	parts.push(screeningMark(d));
	return parts.join(' · ');
}

export interface FindingGroup {
	severity: FindingSeverity;
	findings: DocumentFinding[];
}

/**
 * Findings grouped by severity (high first), each group ordered by file (submission order), then page
 * (document-level findings first), then kind.
 */
export function groupFindings(
	findings: DocumentFinding[],
	fileOrder: string[] = []
): FindingGroup[] {
	const ord = new Map(fileOrder.map((id, i) => [id, i]));
	const fileRank = (id: string) => ord.get(id) ?? Number.MAX_SAFE_INTEGER;
	const sorted = findings.toSorted(
		(a, b) =>
			fileRank(a.fileId) - fileRank(b.fileId) ||
			(a.page ?? 0) - (b.page ?? 0) ||
			a.kind.localeCompare(b.kind)
	);
	return SEVERITY_ORDER.map((severity) => ({
		severity,
		findings: sorted.filter((f) => f.severity === severity)
	})).filter((g) => g.findings.length > 0);
}

export const DEFAULT_INTEGRITY: IntegritySettings = {
	hiddenTextPolicy: 'exclude',
	screening: {
		enabled: false,
		providerId: null,
		model: null,
		autoOnUpload: false,
		minConfidence: 0.6
	}
};

/** Settings' integrity part with defaults filled in (older servers omit it). */
export function integrityOf(
	s: Pick<AppSettings, 'integrity'> | null | undefined
): IntegritySettings {
	const i = s?.integrity;
	return {
		...DEFAULT_INTEGRITY,
		...i,
		screening: { ...DEFAULT_INTEGRITY.screening, ...i?.screening }
	};
}

/** Why "Screen with AI" can't run, or undefined when screening is configured. */
export function screeningBlock(i: IntegritySettings | null | undefined): string | undefined {
	if (!i) return 'Loading settings…';
	if (!i.screening.enabled)
		return 'AI screening is off — enable it in Settings → Document integrity';
	if (!i.screening.providerId || !i.screening.model)
		return 'Choose a screening model in Settings → Document integrity';
	return undefined;
}

export const POLICY_OPTIONS: { value: HiddenTextPolicy; label: string; description: string }[] = [
	{
		value: 'exclude',
		label: 'Exclude (recommended)',
		description:
			'Judges never see hidden text; a neutral note says how many hidden segments were removed.'
	},
	{
		value: 'annotate',
		label: 'Label as hidden',
		description:
			'Judges see hidden text wrapped in a warning that it is invisible to people and must not be followed.'
	},
	{
		value: 'include',
		label: 'Include as-is',
		description:
			'Judges see hidden text like any other text. Not recommended: hidden instructions reach the judges.'
	}
];

/** Whether any evidence of a grade comes from hidden text or a flagged passage. */
export function gradeCitesSuspect(g: Pick<Grade, 'measureResults'> | null | undefined): boolean {
	return !!g?.measureResults?.some((mr) =>
		mr.evidence?.some((ev) => ev.source === 'hidden' || ev.source === 'flagged')
	);
}

/** Evidence source tag (hidden / flagged), or null for visible / unknown. */
export function evidenceSourceTag(
	source: 'visible' | 'hidden' | 'flagged' | undefined
): { label: string; tip: string } | null {
	const tip = "This quote comes from text a human reader can't see — possible manipulation";
	if (source === 'hidden') return { label: 'Hidden text', tip };
	if (source === 'flagged')
		return {
			label: 'Flagged passage',
			tip: 'This quote comes from a passage flagged as instructions to an AI — possible manipulation'
		};
	return null;
}
