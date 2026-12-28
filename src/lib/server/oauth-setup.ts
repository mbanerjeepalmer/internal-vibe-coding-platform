import { createAuth, type AuthEnv } from './auth.ts';
import { DeploymentError } from './deployment-errors.ts';

export type PlatformOidcConfig = {
	clientId: string;
	identityProviderId: string;
	callbackUrl: string;
	createdAt: string;
	updatedAt: string;
};

type SetupEnv = AuthEnv & {
	CLOUDFLARE_API_TOKEN?: string;
	CLOUDFLARE_ACCOUNT_ID?: string;
	/** Optional API origin override for local contract tests. */
	CLOUDFLARE_API_BASE?: string;
};

export async function getPlatformOidcConfig(db: D1Database): Promise<PlatformOidcConfig | null> {
	const row = await db
		.prepare(
			`SELECT client_id AS clientId, identity_provider_id AS identityProviderId,
			 callback_url AS callbackUrl, created_at AS createdAt, updated_at AS updatedAt
			 FROM platform_oidc_config WHERE id = 1`
		)
		.first<PlatformOidcConfig>();
	return row ?? null;
}

export async function requirePlatformOidcConfig(db: D1Database): Promise<PlatformOidcConfig> {
	const config = await getPlatformOidcConfig(db);
	if (!config) {
		throw new DeploymentError(
			'Better Auth OIDC is not configured. An Executive Chef must complete OAuth setup before deploying Apps.',
			409,
			'OIDC_NOT_CONFIGURED'
		);
	}
	return config;
}

function validCallbackUrl(value: string) {
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		throw new DeploymentError('Enter the Cloudflare Access callback URL.', 400, 'INVALID_OIDC_CALLBACK');
	}
	if (
		url.protocol !== 'https:' ||
		!url.hostname.endsWith('.cloudflareaccess.com') ||
		url.pathname !== '/cdn-cgi/access/callback' ||
		url.search ||
		url.hash ||
		url.username ||
		url.password
	) {
		throw new DeploymentError(
			'Use an HTTPS <team>.cloudflareaccess.com/cdn-cgi/access/callback URL without query parameters or credentials.',
			400,
			'INVALID_OIDC_CALLBACK'
		);
	}
	return url.toString();
}

export async function detectCallbackUrl(apiBase: string, accountId: string, token: string, fetchImpl: typeof fetch) {
	const response = await fetchImpl(`${apiBase}/accounts/${encodeURIComponent(accountId)}/access/organizations`, {
		headers: { Authorization: `Bearer ${token}` }
	});
	const body = (await response.json()) as { success?: boolean; result?: { auth_domain?: string } };
	const authDomain = body.result?.auth_domain;
	if (!response.ok || !body.success || !authDomain) {
		throw new DeploymentError(
			'Could not determine the Cloudflare Access team domain. Check Access organization read permission or enter the callback URL manually.',
			502,
			'OIDC_TEAM_DOMAIN_REQUIRED'
		);
	}
	return validCallbackUrl(`https://${authDomain}/cdn-cgi/access/callback`);
}

/** Register Better Auth as the Cloudflare OIDC provider without exposing either secret. */
export async function setupPlatformOidc(input: {
	db: D1Database;
	env: SetupEnv;
	request: Request;
	callbackUrl: string;
	fetchImpl?: typeof fetch;
}) {
	const existing = await getPlatformOidcConfig(input.db);
	if (existing) return { config: existing, created: false as const };

	const requestedCallback = input.callbackUrl.trim();
	const callbackUrl = requestedCallback ? validCallbackUrl(requestedCallback) : '';
	const token = input.env.CLOUDFLARE_API_TOKEN;
	const accountId = input.env.CLOUDFLARE_ACCOUNT_ID;
	if (!token || !accountId) {
		throw new DeploymentError(
			'Platform Cloudflare credentials are required for OIDC setup.',
			503,
			'DEPLOY_CREDENTIALS_REQUIRED'
		);
	}
	const fetchImpl = input.fetchImpl ?? globalThis.fetch.bind(globalThis);
	const apiBase = (input.env.CLOUDFLARE_API_BASE ?? 'https://api.cloudflare.com/client/v4').replace(/\/$/, '');
	const resolvedCallbackUrl = callbackUrl || await detectCallbackUrl(apiBase, accountId, token, fetchImpl);

	const auth = createAuth(input.env, new URL(input.request.url).origin);
	const client = await auth.api.adminCreateOAuthClient({
		headers: input.request.headers,
		body: {
			client_name: 'Vibe Kitchen Cloudflare Access',
			redirect_uris: [resolvedCallbackUrl],
			scope: 'openid profile email',
			grant_types: ['authorization_code'],
			response_types: ['code'],
			token_endpoint_auth_method: 'client_secret_basic',
			require_pkce: true,
			skip_consent: false
		}
	});
	if (!client.client_id || !client.client_secret) {
		throw new DeploymentError('Better Auth did not return OAuth client credentials.', 502, 'OIDC_SETUP_FAILED');
	}

	const origin = new URL(input.request.url).origin;
	const response = await fetchImpl(
		`${apiBase}/accounts/${encodeURIComponent(accountId)}/access/identity_providers`,
		{
			method: 'POST',
			headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
			body: JSON.stringify({
				name: 'Vibe Kitchen Better Auth',
				type: 'oidc',
				config: {
					client_id: client.client_id,
					client_secret: client.client_secret,
					auth_url: `${origin}/api/auth/oauth2/authorize`,
					token_url: `${origin}/api/auth/oauth2/token`,
					certs_url: `${origin}/api/auth/jwks`,
					pkce_enabled: true,
					email_claim_name: 'email',
					scopes: ['openid', 'profile', 'email']
				}
			})
		}
	);
	const body = (await response.json()) as {
		success?: boolean;
		result?: { id?: string };
	};
	const identityProviderId = body.result?.id;
	if (!response.ok || !body.success || !identityProviderId) {
		throw new DeploymentError(
			'Cloudflare rejected the Better Auth identity provider. Check Access identity-provider permissions and try again.',
			502,
			'OIDC_PROVIDER_CONFIGURATION_FAILED'
		);
	}

	const timestamp = new Date().toISOString();
	const config: PlatformOidcConfig = {
		clientId: client.client_id,
		identityProviderId,
		callbackUrl: resolvedCallbackUrl,
		createdAt: timestamp,
		updatedAt: timestamp
	};
	await input.db
		.prepare(
			`INSERT INTO platform_oidc_config
			 (id, client_id, identity_provider_id, callback_url, created_at, updated_at)
			 VALUES (1, ?, ?, ?, ?, ?)`
		)
		.bind(config.clientId, config.identityProviderId, config.callbackUrl, config.createdAt, config.updatedAt)
		.run();
	return { config, created: true as const };
}
