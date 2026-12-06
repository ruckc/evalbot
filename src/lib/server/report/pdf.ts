// Renders a ReportModel as a PDF (pdfkit): cover + summary table, then one section per submission,
// criterion by criterion, judge by judge, with measures, rationales and evidence quotes.
import PDFDocument from 'pdfkit';
import regularUrl from './fonts/LiberationSans-Regular.ttf?inline';
import boldUrl from './fonts/LiberationSans-Bold.ttf?inline';
import italicUrl from './fonts/LiberationSans-Italic.ttf?inline';
import type { ReportEvidence, ReportJudgeGrade, ReportModel, ReportSubmission } from './model';

/** Liberation Sans (SIL OFL, see fonts/LICENSE_LIBERATION): Unicode text the PDF base-14 fonts lack. */
const font = (dataUrl: string) => Buffer.from(dataUrl.slice(dataUrl.indexOf(',') + 1), 'base64');
const FONTS = { regular: font(regularUrl), bold: font(boldUrl), italic: font(italicUrl) };

const MARGIN = 54;
const INK = '#111111';
const MUTED = '#5f6368';
const ACCENT = '#1a4f8b';
const WARN = '#a0461a';
const RULE = '#d0d4d9';

const num = (n: number | null, d = 2) =>
	n == null ? '—' : String(Math.round(n * 10 ** d) / 10 ** d);
const pct = (n: number | null) => (n == null ? '—' : `${Math.round(n * 100)}%`);
// Control characters (other than line breaks) don't render; untrusted text may contain them.
// eslint-disable-next-line no-control-regex
const clean = (s: string) => s.replace(/[\u0000-\u0009\u000b-\u001f\u007f]+/g, ' ').trim();

const POLICY: Record<string, string> = {
	exclude: 'hidden text removed before grading',
	annotate: 'hidden text shown to judges with markers',
	include: 'hidden text graded as ordinary text'
};

type Doc = InstanceType<typeof PDFDocument>;

class Writer {
	readonly doc: Doc;
	constructor(title: string) {
		this.doc = new PDFDocument({
			size: 'LETTER',
			margins: { top: MARGIN, bottom: MARGIN, left: MARGIN, right: MARGIN },
			bufferPages: true,
			info: { Title: title, Creator: 'EvalBot' }
		});
		this.doc.registerFont('regular', FONTS.regular);
		this.doc.registerFont('bold', FONTS.bold);
		this.doc.registerFont('italic', FONTS.italic);
	}

	get width() {
		return this.doc.page.width - MARGIN * 2;
	}
	get bottom() {
		return this.doc.page.height - MARGIN;
	}

	/** Starts a new page unless `space` points still fit (keeps headings with what follows). */
	keep(space: number) {
		if (this.doc.y + space > this.bottom) this.doc.addPage();
	}

	text(
		s: string,
		o: {
			font?: 'regular' | 'bold' | 'italic';
			size?: number;
			color?: string;
			indent?: number;
			gap?: number;
		} = {}
	) {
		const indent = o.indent ?? 0;
		this.doc
			.font(o.font ?? 'regular')
			.fontSize(o.size ?? 10)
			.fillColor(o.color ?? INK)
			.text(clean(s), MARGIN + indent, this.doc.y, {
				width: this.width - indent,
				paragraphGap: o.gap ?? 2
			});
	}

	rule() {
		const y = this.doc.y + 4;
		this.doc
			.moveTo(MARGIN, y)
			.lineTo(MARGIN + this.width, y)
			.lineWidth(0.5)
			.strokeColor(RULE)
			.stroke();
		this.doc.y = y + 8;
	}

	/** Footer on every page: rubric name and "Page i of n". */
	footers(label: string) {
		const { start, count } = this.doc.bufferedPageRange();
		for (let i = start; i < start + count; i++) {
			this.doc.switchToPage(i);
			const margins = this.doc.page.margins;
			const bottom = margins.bottom;
			margins.bottom = 0; // writing inside the bottom margin must not add a page
			const y = this.doc.page.height - MARGIN + 18;
			this.doc.font('regular').fontSize(8).fillColor(MUTED);
			this.doc.text(clean(label), MARGIN, y, { width: this.width * 0.7, lineBreak: false });
			this.doc.text(`Page ${i - start + 1} of ${count}`, MARGIN, y, {
				width: this.width,
				align: 'right',
				lineBreak: false
			});
			margins.bottom = bottom;
		}
	}

	finish(): Promise<Buffer> {
		return new Promise((resolve, reject) => {
			const chunks: Buffer[] = [];
			this.doc.on('data', (c: Buffer) => chunks.push(c));
			this.doc.on('end', () => resolve(Buffer.concat(chunks)));
			this.doc.on('error', reject);
			this.doc.end();
		});
	}
}

function cover(w: Writer, r: ReportModel) {
	w.text('Evaluation report', { font: 'bold', size: 22, color: ACCENT, gap: 4 });
	w.text(r.rubricName, { font: 'bold', size: 15, gap: 10 });
	const when = new Date(r.generatedAt).toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
	w.text(`Generated ${when} · rubric version ${r.rubricVersion}`, { color: MUTED, size: 9 });
	w.text(
		`Hidden text: ${POLICY[r.hiddenTextPolicy] ?? r.hiddenTextPolicy} · ${r.submissions.length} submission${r.submissions.length === 1 ? '' : 's'}`,
		{ color: MUTED, size: 9 }
	);
	w.text(
		`Judges: ${r.judges.length ? r.judges.map((j) => `${j.label} (${j.model})`).join(', ') : 'none yet'}`,
		{ color: MUTED, size: 9, gap: 8 }
	);
	w.text(
		'Scores are on each criterion’s own scale; the total is the weighted mean across criteria on 0–100. Evidence quotes are the judges’ own citations: “not found” means EvalBot could not locate the quote in the submission text.',
		{ size: 9, color: MUTED, gap: 10 }
	);
	w.rule();
}

/** Submission | Total | Complete | Integrity, repeating the header on a new page. */
function summaryTable(w: Writer, subs: ReportSubmission[]) {
	w.text('Summary', { font: 'bold', size: 14, gap: 6 });
	const cols = [
		{ title: 'Submission', width: 0.4 },
		{ title: 'Total (0–100)', width: 0.14 },
		{ title: 'Complete', width: 0.11 },
		{ title: 'Integrity', width: 0.35 }
	].map((c) => ({ ...c, width: c.width * w.width }));
	const row = (cells: string[], font: 'regular' | 'bold') => {
		w.doc.font(font).fontSize(9);
		const h = Math.max(
			...cells.map((s, i) => w.doc.heightOfString(clean(s), { width: cols[i].width - 6 }))
		);
		if (w.doc.y + h + 4 > w.bottom) {
			w.doc.addPage();
			if (font === 'regular')
				row(
					cols.map((c) => c.title),
					'bold'
				);
		}
		const y = w.doc.y;
		let x = MARGIN;
		cells.forEach((s, i) => {
			w.doc
				.font(font)
				.fontSize(9)
				.fillColor(INK)
				.text(clean(s), x, y, { width: cols[i].width - 6 });
			x += cols[i].width;
		});
		w.doc.y = y + h + 4;
	};
	row(
		cols.map((c) => c.title),
		'bold'
	);
	for (const s of subs)
		row([s.filename, num(s.total, 1), s.complete ? 'yes' : 'no', s.integrity], 'regular');
}

function evidenceLine(e: ReportEvidence): string {
	const where = [e.page != null ? `p. ${e.page}` : null, e.file].filter(Boolean).join(', ');
	const flags = [
		e.verified ? null : 'not found in the submission',
		e.source === 'hidden' ? 'from hidden text' : null,
		e.source === 'flagged' ? 'from a flagged passage' : null
	].filter(Boolean);
	return [where || 'location not given', ...flags].join(' · ');
}

function judgeBlock(w: Writer, g: ReportJudgeGrade, scale: string) {
	w.keep(48);
	const head = `${g.judgeLabel}${g.model ? ` · ${g.model}` : ''}`;
	w.text(head, { font: 'bold', size: 10.5, color: ACCENT, gap: 1, indent: 8 });
	if (g.status !== 'done') {
		const why =
			g.status === 'error'
				? `Failed: ${g.error ?? 'unknown error'}`
				: `Not graded yet (${g.status})`;
		w.text(why, { color: WARN, size: 9, indent: 8, gap: 6 });
		return;
	}
	w.text(
		`Score ${num(g.score)} on ${scale} · confidence ${pct(g.confidence)}${g.outdated ? ' · outdated: graded before the latest change' : ''}`,
		{ size: 9, color: g.outdated ? WARN : MUTED, indent: 8, gap: 2 }
	);
	if (g.summary) w.text(g.summary, { size: 9.5, indent: 8, gap: 4 });
	for (const m of g.measures) {
		w.keep(30);
		const value =
			m.kind === 'boolean'
				? m.value >= 1
					? 'yes'
					: 'no'
				: m.max != null
					? `${num(m.value)} of ${m.max}`
					: num(m.value);
		w.text(`${m.question} — ${value}`, { font: 'bold', size: 9, indent: 20, gap: 1 });
		if (m.rationale) w.text(m.rationale, { size: 9, indent: 20, gap: 2 });
		for (const e of m.evidence) {
			w.keep(24);
			w.text(`“${e.quote}”`, { font: 'italic', size: 9, indent: 32, gap: 0 });
			w.text(evidenceLine(e), {
				size: 8,
				color: e.verified && e.source !== 'hidden' && e.source !== 'flagged' ? MUTED : WARN,
				indent: 32,
				gap: 3
			});
		}
	}
	w.doc.moveDown(0.4);
}

function submissionSection(w: Writer, s: ReportSubmission) {
	w.doc.addPage();
	w.text(s.filename, { font: 'bold', size: 16, gap: 2 });
	w.text(
		`Total ${num(s.total, 1)} of 100${s.complete ? '' : ' · incomplete: not every criterion has a grade from every judge'}`,
		{ size: 10, color: s.complete ? INK : WARN, gap: 1 }
	);
	w.text(`Integrity: ${s.integrity}`, { size: 9, color: MUTED, gap: 4 });
	w.rule();
	for (const c of s.criteria) {
		w.keep(70);
		const scale = `${c.scaleMin}–${c.scaleMax}`;
		w.text(c.path, { font: 'bold', size: 12, gap: 1 });
		w.text(`Mean ${num(c.meanScore)} on ${scale}${c.disagreement ? ' · judges disagree' : ''}`, {
			size: 9,
			color: c.disagreement ? WARN : MUTED,
			gap: 4
		});
		if (!c.judges.length) w.text('No grades yet.', { size: 9, color: MUTED, indent: 8, gap: 6 });
		for (const g of c.judges) judgeBlock(w, g, scale);
		w.rule();
	}
}

/** The report as a PDF (US Letter). */
export async function renderReportPdf(r: ReportModel): Promise<Buffer> {
	const w = new Writer(`${r.rubricName}: evaluation report`);
	cover(w, r);
	if (r.submissions.length > 1) summaryTable(w, r.submissions);
	for (const s of r.submissions) submissionSection(w, s);
	w.footers(`${r.rubricName} · evaluation report`);
	return w.finish();
}
