import { redirect } from '@sveltejs/kit';
import { configuration } from '#lib/server/auth.ts';
import { validReturnTo } from '#lib/server/sso.ts';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = ({ locals, url }) => {
	const rawReturnTo = url.searchParams.get('returnTo');
	const returnTo = validReturnTo(rawReturnTo) ? rawReturnTo : null;
	if (locals.operator) {
		redirect(303, returnTo ?? '/');
	}
	let ssoTarget: string | null = null;
	if (returnTo) {
		const redirectUri = new URL(returnTo, 'https://localhost').searchParams.get('redirect_uri');
		if (redirectUri) ssoTarget = new URL(redirectUri).host;
	}
	return { configured: configuration().ready, returnTo, ssoTarget };
};
