import { json } from '@sveltejs/kit';
import {
	authenticateClient,
	consumeAuthorizationCode,
	createAccessToken,
	ssoConfiguration,
	verifyPkce
} from '#lib/server/sso.ts';
import type { RequestHandler } from './$types';

function tokenError(status: number, errorCode: string, description: string) {
	return json(
		{ error: errorCode, error_description: description },
		{ status, headers: { 'Cache-Control': 'no-store' } }
	);
}

export const POST: RequestHandler = async ({ request }) => {
	if (!ssoConfiguration().ready) {
		return tokenError(503, 'temporarily_unavailable', 'SSO provider is awaiting operator configuration.');
	}

	const body = await request.text();
	const params = new URLSearchParams(body);

	const client = authenticateClient(request, params);
	if (!client) {
		return tokenError(401, 'invalid_client', 'Invalid client credentials.');
	}

	if (params.get('grant_type') !== 'authorization_code') {
		return tokenError(400, 'unsupported_grant_type', 'Only grant_type=authorization_code is supported.');
	}

	const code = params.get('code');
	const redirectUri = params.get('redirect_uri');
	if (!code || !redirectUri) {
		return tokenError(400, 'invalid_request', 'Missing code or redirect_uri.');
	}

	const entry = consumeAuthorizationCode(code);
	if (!entry || entry.clientId !== client.clientId || entry.redirectUri !== redirectUri) {
		return tokenError(400, 'invalid_grant', 'Authorization code is invalid, expired, or already used.');
	}

	const codeVerifier = params.get('code_verifier');
	if (!verifyPkce(codeVerifier, entry.codeChallenge, entry.codeChallengeMethod)) {
		return tokenError(400, 'invalid_grant', 'PKCE code_verifier verification failed.');
	}

	const { token, expiresIn, scope } = createAccessToken({
		clientId: client.clientId,
		user: entry.user,
		scope: entry.scope
	});

	return json(
		{
			access_token: token,
			token_type: 'Bearer',
			expires_in: expiresIn,
			scope
		},
		{ headers: { 'Cache-Control': 'no-store' } }
	);
};
