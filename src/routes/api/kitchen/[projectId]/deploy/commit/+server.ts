import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { requireAppAccess } from '$lib/server/authz';
import { getDeployCredentials } from '$lib/server/deploy-credentials';
import { deployExactCommit } from '$lib/server/exact-deployment';
import { GitSourceError } from '$lib/server/git/model';
import { WorkerContractError } from '$lib/server/worker-deployment';

export const POST: RequestHandler = async (event) => {
	const { db, user, app } = await requireAppAccess(event);
	const body = (await event.request.json().catch(() => ({}))) as { commit?: unknown };
	if (typeof body.commit !== 'string') {
		return json(
			{ success: false, code: 'INVALID_COMMIT', log: 'Expected a full 40-character Git commit SHA.' },
			{ status: 400 }
		);
	}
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

	const deploymentContext = {
			db,
			platform: event.platform!,
			user,
			app,
			credentials,
			requestOrigin: event.url.origin,
			commit: body.commit,
			stage: undefined as string | undefined
		};
	try {
		const result = await deployExactCommit(deploymentContext);
		return json(result, { status: result.success ? 200 : 502 });
	} catch (error) {
		if (error instanceof WorkerContractError) {
			return json(
				{
					success: false,
					code: 'CONTRACT_INVALID',
					log: error.message,
					issues: error.issues
				},
				{ status: 422 }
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
		console.error(`Exact-commit deployment failed at stage: ${deploymentContext.stage ?? 'unknown'} (${errorName})`);
		return json(
			{ success: false, code: 'API_ERROR', log: 'The exact-commit deployment failed unexpectedly.' },
			{ status: 500 }
		);
	}
};
