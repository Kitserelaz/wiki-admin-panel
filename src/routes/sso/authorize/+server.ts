import { error, redirect } from '@sveltejs/kit';
import { cookieOptions } from '#lib/server/auth.ts';
import {
	createAuthorizationCode,
	returnToCookie,
	ssoConfiguration,
	validateClient
} from '#lib/server/sso.ts';
import type { RequestHandler } from './$types';

function oauthErrorRedirect(redirectUri: string, code: string, description: string, state: string | null): never {
	const target = new URL(redirectUri);
	target.searchParams.set('error', code);
	target.searchParams.set('error_description', description);
	if (state) target.searchParams.set('state', state);
	redirect(302, target.href, { external: [target.origin] });
}

export const GET: RequestHandler = ({ cookies, locals, url }) => {
	if (!ssoConfiguration().ready) {
		error(503, 'SSO provider is awaiting operator configuration.');
	}

	const clientId = url.searchParams.get('client_id');
	const redirectUri = url.searchParams.get('redirect_uri');
	const client = validateClient(clientId, redirectUri);
	if (!client || !redirectUri) {
		error(400, 'Invalid client_id or redirect_uri.');
	}

	const state = url.searchParams.get('state');
	const responseType = url.searchParams.get('response_type');
	if (responseType !== 'code') {
		oauthErrorRedirect(redirectUri, 'unsupported_response_type', 'Only response_type=code is supported.', state);
	}
	if (!state) {
		oauthErrorRedirect(redirectUri, 'invalid_request', 'Missing required state parameter.', null);
	}

	const codeChallenge = url.searchParams.get('code_challenge') ?? undefined;
	const codeChallengeMethod = url.searchParams.get('code_challenge_method') ?? undefined;
	if (codeChallenge && codeChallengeMethod && codeChallengeMethod !== 'S256' && codeChallengeMethod !== 'plain') {
		oauthErrorRedirect(redirectUri, 'invalid_request', 'Unsupported code_challenge_method.', state);
	}

	if (!locals.operator) {
		cookies.set(returnToCookie, `${url.pathname}${url.search}`, {
			...cookieOptions(),
			maxAge: 600
		});
		redirect(303, '/login');
	}

	const scope = url.searchParams.get('scope')?.trim() || 'openid profile email';
	const code = createAuthorizationCode({
		clientId: client.clientId,
		redirectUri,
		user: locals.operator,
		scope,
		codeChallenge,
		codeChallengeMethod
	});

	const target = new URL(redirectUri);
	target.searchParams.set('code', code);
	target.searchParams.set('state', state);
	redirect(302, target.href, { external: [target.origin] });
};
