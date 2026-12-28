import { error, redirect } from '@sveltejs/kit';
import { verifyOAuthQueryParams } from '@better-auth/oauth-provider';
import { createAuth, type AuthEnv } from '$lib/server/auth';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ request, platform, locals, url }) => {
	if (!locals.user) redirect(307, `/signin${url.search}`);
	if (!platform?.env.DB) throw error(500, 'Cloudflare D1 is required for authentication.');

	const params = url.searchParams;
	const signedNames = new Set(['sig', 'ba_param', ...params.getAll('ba_param')]);
	const query = new URLSearchParams([...params].filter(([key]) => signedNames.has(key))).toString();
	const auth = createAuth(platform.env as AuthEnv, url.origin);
	const { secret } = await auth.$context;
	if (!query || !(await verifyOAuthQueryParams(query, secret))) {
		throw error(400, 'This authorization request is invalid or has expired. Return to the App and try again.');
	}

	const signed = new URLSearchParams(query);
	const clientId = signed.get('client_id');
	if (!clientId) throw error(400, 'The authorization request is missing its client.');
	const client = await auth.api.getOAuthClientPublic({
		query: { client_id: clientId },
		headers: request.headers
	});
	const redirectUri = signed.get('redirect_uri') ?? '';
	let redirectDisplay = redirectUri;
	try {
		redirectDisplay = new URL(redirectUri).host;
	} catch {
		// Native/custom-scheme clients have no host; show the complete signed URI.
	}

	return {
		clientName: client.client_name ?? 'Cloudflare Access',
		redirectDisplay,
		scopes: (signed.get('scope') ?? 'openid profile email').split(' ').filter(Boolean)
	};
};
