import { json } from '@sveltejs/kit';
import { env as privateEnv } from '$env/dynamic/private';
import type { RequestHandler } from './$types';
import { requireExecutiveChef } from '$lib/server/executive';
import { DeploymentError } from '$lib/server/deployment-errors';
import { setupPlatformOidc } from '$lib/server/oauth-setup';

export const POST: RequestHandler = async (event) => {
	const { db } = await requireExecutiveChef(event);
	try {
		const body = (await event.request.json().catch(() => ({}))) as { callbackUrl?: unknown };
		const result = await setupPlatformOidc({
			db,
			env: { ...event.platform!.env, ...privateEnv },
			request: event.request,
			callbackUrl: typeof body.callbackUrl === 'string' ? body.callbackUrl : ''
		});
		return json(
			{
				configured: true,
				created: result.created,
				clientId: result.config.clientId,
				identityProviderId: result.config.identityProviderId
			},
			{ headers: { 'cache-control': 'no-store' } }
		);
	} catch (error) {
		if (error instanceof DeploymentError) {
			return json({ configured: false, error: error.message }, { status: error.status });
		}
		console.error('OIDC setup failed', error && typeof error === 'object' && 'constructor' in error ? error.constructor.name : 'Error');
		return json({ configured: false, error: 'OIDC setup failed unexpectedly.' }, { status: 500 });
	}
};
