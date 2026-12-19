import { fail, redirect } from '@sveltejs/kit';
import { configuration, localAdminConfiguration, signInLocal, verifyLocalAdmin } from '#lib/server/auth.ts';
import { validReturnTo } from '#lib/server/sso.ts';
import type { Actions, PageServerLoad } from './$types';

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
	return {
		configured: configuration().ready,
		localEnabled: localAdminConfiguration().ready,
		returnTo,
		ssoTarget
	};
};

export const actions: Actions = {
	default: async ({ request, cookies }) => {
		const form = await request.formData();
		const username = String(form.get('username') ?? '').trim();
		const password = String(form.get('password') ?? '');
		const rawReturnTo = form.get('returnTo');
		const returnTo = typeof rawReturnTo === 'string' && validReturnTo(rawReturnTo) ? rawReturnTo : null;
		if (!localAdminConfiguration().ready) {
			return fail(503, { error: 'Password sign-in is not configured.', username });
		}
		if (!verifyLocalAdmin(username, password)) {
			return fail(400, { error: 'Invalid username or password.', username });
		}
		signInLocal(cookies, username);
		redirect(303, returnTo ?? '/');
	}
};
