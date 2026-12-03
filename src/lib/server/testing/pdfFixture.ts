// Test helper: tiny valid PDFs (one text line per page).

/**
 * A one-page PDF with a visible line and a second line drawn in white on the white page (hidden from
 * readers, extracted by text extraction). Text must not contain parentheses or backslashes.
 */
export function makeHiddenTextPdf(visible: string, hidden: string): Uint8Array {
	return makePdf([`${visible}) Tj ET 1 1 1 rg BT /F1 12 Tf 72 700 Td (${hidden}`]);
}

/** Build a minimal valid PDF with one text line per page. */
export function makePdf(pages: string[]): Uint8Array {
	const objs: string[] = [];
	const n = pages.length;
	const pageIds = pages.map((_, i) => 3 + i * 2);
	objs.push('<< /Type /Catalog /Pages 2 0 R >>');
	objs.push(`<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${n} >>`);
	const fontId = 3 + n * 2;
	pages.forEach((text, i) => {
		const content = `BT /F1 12 Tf 72 720 Td (${text}) Tj ET`;
		objs.push(
			`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${fontId} 0 R >> >> /Contents ${4 + i * 2} 0 R >>`
		);
		objs.push(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
	});
	objs.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
	let out = '%PDF-1.4\n';
	const offsets: number[] = [];
	objs.forEach((o, i) => {
		offsets.push(out.length);
		out += `${i + 1} 0 obj\n${o}\nendobj\n`;
	});
	const xref = out.length;
	out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
	for (const off of offsets) out += `${String(off).padStart(10, '0')} 00000 n \n`;
	out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
	return new TextEncoder().encode(out);
}
