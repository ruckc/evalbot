/**
 * Starts a download of `url` (a menu item is a link that can't carry the `download` attribute).
 * `name` suggests a filename; without it the server's Content-Disposition (or the URL) decides.
 */
export function downloadUrl(url: string, name = ''): void {
	const a = document.createElement('a');
	a.href = url;
	a.download = name;
	document.body.append(a);
	a.click();
	a.remove();
}
