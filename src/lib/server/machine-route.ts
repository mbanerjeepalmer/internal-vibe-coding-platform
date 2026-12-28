import { json } from '@sveltejs/kit';
import { MachineAuthError } from './machine-auth';
import { MachineCredentialError } from './machine-credentials';
import { DeploymentError } from './deployment-service';
import { GitSourceError } from './git/model';
import { getAppRepository } from './git/control-plane';
import { getDeployCredentials } from './deploy-credentials';

export function machineErrorResponse(error: unknown) {
	if (
		error instanceof MachineAuthError ||
		error instanceof MachineCredentialError ||
		error instanceof DeploymentError ||
		error instanceof GitSourceError
	) {
		return json(
			{
				error: { code: error.code, message: error.message },
				...('deploymentId' in error && error.deploymentId ? { deploymentId: error.deploymentId } : {})
			},
			{ status: error.status }
		);
	}
	const errorName = error && typeof error === 'object' && 'constructor' in error
		? error.constructor.name
		: 'Error';
	console.error(`Machine route failed (${errorName})`);
	return json(
		{ error: { code: 'API_ERROR', message: 'The request failed unexpectedly.' } },
		{ status: 500 }
	);
}

export function requiredIdempotencyKey(request: Request) {
	const key = request.headers.get('idempotency-key')?.trim() ?? '';
	if (!key) {
		throw new DeploymentError('Idempotency-Key header is required.', 400, 'IDEMPOTENCY_KEY_REQUIRED');
	}
	return key;
}

export async function machineDeploymentResources(
	db: D1Database,
	app: { id: string; kitchenId: string },
	platform: App.Platform | undefined
) {
	const [credentials, repository] = await Promise.all([
		getDeployCredentials(db, app.kitchenId, platform),
		getAppRepository(db, app.id)
	]);
	if (!credentials) {
		throw new DeploymentError(
			'Kitchen deploy credentials are not configured.',
			409,
			'DEPLOY_CREDENTIALS_REQUIRED'
		);
	}
	if (!repository) {
		throw new DeploymentError('Link a GitHub repository before deploying.', 409, 'SYNC_REQUIRED');
	}
	return { credentials, repository };
}
