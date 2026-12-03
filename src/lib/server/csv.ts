// CSV cells safe for spreadsheets: RFC 4180 quoting, plus formula-injection neutralization (a cell
// starting with = + - @ TAB or CR is prefixed with an apostrophe, so Excel/LibreOffice/Sheets treat it
// as text instead of a formula). Submission names and file names are attacker-controlled. Plain numbers
// ("-1.5") are left alone.
const NUMBER = /^[-+]?\d+(?:\.\d+)?(?:e[-+]?\d+)?$/i;

export function csvCell(v: string | number | null | undefined): string {
	let s = v == null ? '' : String(v);
	if (!NUMBER.test(s) && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
	return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function csvLine(cells: (string | number | null | undefined)[]): string {
	return cells.map(csvCell).join(',');
}
