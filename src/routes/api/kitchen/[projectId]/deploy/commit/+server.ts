import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { requireAppAccess } from '$lib/server/authz';
import { getDeployCredentials } from '$lib/server/deploy-credentials';
import { getAppRepository } from '$lib/server/git/control-plane';
import { GitSourceError } from '$lib/server/git/model';
import {
	DeploymentError,
	deploymentHttpStatus,
	findDeploymentReplay
} from '$lib/server/deployment-service';
import { d1DeploymentStore } from '$lib/server/deployment-store';
import { deploymentView, runRouteDeployment } from '$lib/server/deployment-route';

export const POST: RequestHandler = async (event) => {
	const { db, user, app } = await requireAppAccess(event);
	const body = (await event.request.json().catch(() => ({}))) as { commit?: unknown };
	if (typeof body.commit !== 'string') {
		return json(
			{ success: false, code: 'INVALID_COMMIT', log: 'Expected a full 40-character Git commit SHA.' },
			{ status: 400 }
		);
	}
	try {
		const idempotencyKey = event.request.headers.get('idempotency-key') ?? crypto.randomUUID();
		const replay = await findDeploymentReplay({
			store: d1DeploymentStore(db),
			appId: app.id,
			userId: user.id,
			idempotencyKey,
			commit: body.commit
		});
		if (replay) return json(deploymentView(replay), { status: deploymentHttpStatus(replay) });
		const credentials = await getDeployCredentials(db, app.kitchenId, event.platform);
		if (!credentials) {
			return json(
				{
					success: false,
					code: 'DEPLOY_CREDENTIALS_REQUIRED',
					log: 'Set CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID in Kitchen secrets to manage this deployment.'
				},
				{ status: 409 }
			);
		}
		const repository = await getAppRepository(db, app.id);
		if (!repository) {
			return json(
				{ success: false, code: 'SYNC_REQUIRED', log: 'Link a GitHub repository before using exact-commit deployment.' },
				{ status: 409 }
			);
		}
		const { record } = await runRouteDeployment({
			db,
			platform: event.platform!,
			user,
			app,
			repository,
			credentials,
			requestOrigin: event.url.origin,
			commit: body.commit,
			idempotencyKey
		});
		return json(deploymentView(record), { status: deploymentHttpStatus(record) });
	} catch (error) {
		if (error instanceof DeploymentError) {
			return json(
				{
					success: false,
					code: error.code,
					log: error.message,
					deploymentId: error.deploymentId
				},
				{ status: error.status }
			);
		}
		if (error instanceof GitSourceError) {
			return json(
				{ success: false, code: error.code, log: error.message },
				{ status: error.status }
			);
		}
		const errorName = error && typeof error === 'object' && 'constructor' in error
			? error.constructor.name
			: 'Error';
		console.error(`Exact-commit deployment route failed (${errorName})`);
		return json(
			{ success: false, code: 'API_ERROR', log: 'The exact-commit deployment failed unexpectedly.' },
			{ status: 500 }
		);
	}
};
