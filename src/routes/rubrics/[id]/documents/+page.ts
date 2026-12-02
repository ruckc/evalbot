// The former Submissions and Results tabs are one page now: keep old links (and their deep-link
// query, e.g. ?view=…&file=…&page= or ?viewer=…) working.
import { redirect } from '@sveltejs/kit';
import { resolve } from '$app/paths';
import type { PageLoad } from './$types';

export const load: PageLoad = ({ params, url }) => {
	redirect(307, `${resolve('/rubrics/[id]/submissions', { id: params.id })}${url.search}`);
};
