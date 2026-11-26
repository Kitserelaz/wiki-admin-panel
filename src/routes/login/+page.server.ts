import { redirect } from '@sveltejs/kit';
import { configuration, cookieOptions } from '#lib/server/auth.ts';
import { returnToCookie, validReturnTo } from '#lib/server/sso.ts';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = ({ cookies, locals, url }) => {
	if (url.searchParams.get('source') === 'grafana') {
		cookies.delete(returnToCookie, cookieOptions());
	}
	if (locals.operator) {
		const returnTo = cookies.get(returnToCookie);
		if (validReturnTo(returnTo)) {
			cookies.delete(returnToCookie, cookieOptions());
			redirect(303, returnTo);
		}
		redirect(303, '/');
	}
	return { configured: configuration().ready };
};
