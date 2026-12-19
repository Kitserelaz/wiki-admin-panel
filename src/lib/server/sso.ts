import { env } from 'node:process';
import { createHash, timingSafeEqual } from 'node:crypto';
import { configuration as authConfiguration, nonce, type Operator } from '#lib/server/auth.ts';

export type SsoClient = {
	clientId: string;
	clientSecret: string;
	redirectUris: Set<string>;
};

type AuthorizationCodeEntry = {
	clientId: string;
	redirectUri: string;
	user: Operator;
	scope: string;
	codeChallenge?: string;
	codeChallengeMethod?: string;
	expires: number;
};

type AccessTokenEntry = {
	clientId: string;
	user: Operator;
	scope: string;
	expires: number;
};

const authCodeLifetimeMs = 5 * 60 * 1000;
const accessTokenLifetimeMs = 60 * 60 * 1000;
const returnToLifetimeMs = 10 * 60 * 1000;

const authorizationCodes = new Map<string, AuthorizationCodeEntry>();
const accessTokens = new Map<string, AccessTokenEntry>();
const ssoAuthorizedUsers = new Set<string>();
const pendingReturnTo = new Map<string, { target: string; expires: number }>();

function sha256(value: string): Buffer {
	return createHash('sha256').update(value).digest();
}

export function constantTimeEqual(a: string, b: string): boolean {
	return timingSafeEqual(sha256(a), sha256(b));
}

export function ssoConfiguration() {
	const clients = new Map<string, SsoClient>();
	const clientId = env.SSO_GRAFANA_CLIENT_ID?.trim();
	const clientSecret = env.SSO_GRAFANA_CLIENT_SECRET?.trim();
	const redirectUris = new Set(
		(env.SSO_GRAFANA_REDIRECT_URI || '')
			.split(',')
			.map((uri) => uri.trim())
			.filter(Boolean)
	);
	if (clientId && clientSecret && redirectUris.size > 0) {
		clients.set(clientId, { clientId, clientSecret, redirectUris });
	}
	return { clients, ready: clients.size > 0 };
}

export function validateClient(clientId: string | null, redirectUri: string | null): SsoClient | null {
	if (!clientId || !redirectUri) return null;
	const config = ssoConfiguration();
	const client = config.clients.get(clientId);
	if (!client || !client.redirectUris.has(redirectUri)) return null;
	return client;
}

function decodeBasicCredential(value: string): string {
	try {
		return decodeURIComponent(value.replace(/\+/g, '%20'));
	} catch {
		return value;
	}
}

export function authenticateClient(request: Request, params: URLSearchParams): SsoClient | null {
	let clientId: string | null = null;
	let clientSecret: string | null = null;

	const auth = request.headers.get('authorization');
	if (auth && /^Basic\s+/i.test(auth)) {
		const encoded = auth.replace(/^Basic\s+/i, '').trim();
		const decoded = Buffer.from(encoded, 'base64').toString('utf8');
		const colon = decoded.indexOf(':');
		if (colon > 0) {
			clientId = decodeBasicCredential(decoded.slice(0, colon));
			clientSecret = decodeBasicCredential(decoded.slice(colon + 1));
		}
	}

	if (!clientId || !clientSecret) {
		clientId = params.get('client_id');
		clientSecret = params.get('client_secret');
	}

	if (!clientId || !clientSecret) return null;
	const client = ssoConfiguration().clients.get(clientId);
	if (!client || !constantTimeEqual(clientSecret, client.clientSecret)) return null;
	return client;
}

function pruneExpired() {
	const now = Date.now();
	for (const [code, entry] of authorizationCodes) {
		if (entry.expires <= now) authorizationCodes.delete(code);
	}
	for (const [token, entry] of accessTokens) {
		if (entry.expires <= now) accessTokens.delete(token);
	}
	for (const [state, entry] of pendingReturnTo) {
		if (entry.expires <= now) pendingReturnTo.delete(state);
	}
}

export function createAuthorizationCode(input: {
	clientId: string;
	redirectUri: string;
	user: Operator;
	scope: string;
	codeChallenge?: string;
	codeChallengeMethod?: string;
}): string {
	pruneExpired();
	const code = nonce();
	ssoAuthorizedUsers.add(input.user.id);
	authorizationCodes.set(code, {
		...input,
		expires: Date.now() + authCodeLifetimeMs
	});
	return code;
}

export function revokeSsoUser(userId: string): boolean {
	for (const [code, entry] of authorizationCodes) {
		if (entry.user.id === userId) authorizationCodes.delete(code);
	}
	for (const [token, entry] of accessTokens) {
		if (entry.user.id === userId) accessTokens.delete(token);
	}
	return ssoAuthorizedUsers.delete(userId);
}

export function grafanaLogoutUrl(): string | null {
	const config = ssoConfiguration();
	const client = env.SSO_GRAFANA_CLIENT_ID?.trim()
		? config.clients.get(env.SSO_GRAFANA_CLIENT_ID.trim())
		: undefined;
	if (!client) return null;
	const firstUri = client.redirectUris.values().next().value;
	if (!firstUri) return null;
	return `${new URL(firstUri).origin}/logout`;
}

export function consumeAuthorizationCode(code: string): AuthorizationCodeEntry | null {
	pruneExpired();
	const entry = authorizationCodes.get(code);
	if (!entry) return null;
	authorizationCodes.delete(code);
	if (entry.expires <= Date.now()) return null;
	return entry;
}

export function verifyPkce(
	verifier: string | null,
	challenge: string | undefined,
	method: string | undefined
): boolean {
	if (!challenge) return true;
	if (!verifier) return false;
	if (method === 'S256') {
		const computed = createHash('sha256').update(verifier).digest('base64url');
		return constantTimeEqual(computed, challenge);
	}
	if (!method || method === 'plain') {
		return constantTimeEqual(verifier, challenge);
	}
	return false;
}

export function createAccessToken(input: { clientId: string; user: Operator; scope: string }) {
	pruneExpired();
	const token = nonce();
	accessTokens.set(token, {
		...input,
		expires: Date.now() + accessTokenLifetimeMs
	});
	return { token, expiresIn: Math.floor(accessTokenLifetimeMs / 1000), scope: input.scope };
}

export function verifyAccessToken(authHeader: string | null): AccessTokenEntry | null {
	pruneExpired();
	if (!authHeader || !/^Bearer\s+/i.test(authHeader)) return null;
	const token = authHeader.replace(/^Bearer\s+/i, '').trim();
	const entry = accessTokens.get(token);
	if (!entry || entry.expires <= Date.now()) return null;
	if (entry.user.source === 'local') return entry;
	const authConfig = authConfiguration();
	if (!authConfig.ready || !authConfig.allowedIds.has(entry.user.id)) {
		accessTokens.delete(token);
		return null;
	}
	return entry;
}

export function validReturnTo(target: string | null | undefined): target is string {
	if (!target || !target.startsWith('/sso/authorize')) return false;
	if (target.startsWith('//') || target.includes('\\')) return false;
	try {
		const parsed = new URL(target, 'https://localhost');
		if (parsed.origin !== 'https://localhost' || parsed.pathname !== '/sso/authorize') return false;
		return validateClient(parsed.searchParams.get('client_id'), parsed.searchParams.get('redirect_uri')) !== null;
	} catch {
		return false;
	}
}

export function saveStateReturnTo(state: string, target: string | null | undefined): void {
	pruneExpired();
	if (!validReturnTo(target)) return;
	pendingReturnTo.set(state, { target, expires: Date.now() + returnToLifetimeMs });
}

export function consumeStateReturnTo(state: string | null): string | null {
	pruneExpired();
	if (!state) return null;
	const entry = pendingReturnTo.get(state);
	if (!entry) return null;
	pendingReturnTo.delete(state);
	if (entry.expires <= Date.now() || !validReturnTo(entry.target)) return null;
	return entry.target;
}

export function openIdConfiguration(origin: string) {
	return {
		issuer: `${origin}/sso`,
		authorization_endpoint: `${origin}/sso/authorize`,
		token_endpoint: `${origin}/sso/token`,
		userinfo_endpoint: `${origin}/sso/userinfo`,
		response_types_supported: ['code'],
		subject_types_supported: ['public'],
		scopes_supported: ['openid', 'profile', 'email'],
		token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post'],
		code_challenge_methods_supported: ['S256', 'plain']
	};
}
