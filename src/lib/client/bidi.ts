// Bidi isolation for untrusted names (submission, file and archive names). A name containing a
// right-to-left override (e.g. "invoice‮fdp.exe") must not reorder the text around it or disguise
// itself. In markup, wrap names in <bdi>; in plain strings (titles, tooltips, toasts) use isolate().

const FSI = '⁨'; // FIRST STRONG ISOLATE
const PDI = '⁩'; // POP DIRECTIONAL ISOLATE

/** Wraps a name in FSI…PDI so its direction controls stay inside it. */
export function isolate(name: string | null | undefined): string {
	return `${FSI}${name ?? ''}${PDI}`;
}
