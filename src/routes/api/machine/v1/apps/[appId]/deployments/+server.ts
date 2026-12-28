import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { requireMachineAccess } from '$lib/server/machine-auth';
import { d1DeploymentStore } from '$lib/server/deployment-store';
import {
	DeploymentError,
	deploymentHttpStatus,
	findDeploymentReplay,
	listDeployments
} from '$lib/server/deployment-service';
import { deploymentSummary, deploymentView, runRouteDeployment } from '$lib/server/deployment-route';
import {
	machineDeploymentResources,
	machineErrorResponse,
	requiredIdempotencyKey
} from '$lib/server/machine-route';

export const GET: RequestHandler = async (event) => {
	try {
		const { db, app } = await requireMachineAccess(event, 'deployments:read');
		const rawLimit = event.url.searchParams.get('limit') ?? '20';
		const limit = Number(rawLimit);
		if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
			throw new DeploymentError('Limit must be an integer between 1 and 50.', 400, 'INVALID_LIMIT');
		}
		const deployments = await listDeployments(d1DeploymentStore(db), app.id, limit);
		return json({ deployments: deployments.map(deploymentSummary) });
	} catch (error) {
		return machineErrorResponse(error);
	}
};

export const POST: RequestHandler = async (event) => {
	try {
		const { db, app, user, credential } = await requireMachineAccess(event, 'deployments:write');
		const body = (await event.request.json().catch(() => ({}))) as { commit?: unknown };
		if (typeof body.commit !== 'string') {
			throw new DeploymentError('Expected a full 40-character Git commit SHA.', 400, 'INVALID_COMMIT');
		}
		const idempotencyKey = requiredIdempotencyKey(event.request);
		const replay = await findDeploymentReplay({
			store: d1DeploymentStore(db),
			appId: app.id,
			userId: user.id,
			idempotencyKey,
			commit: body.commit
		});
		if (replay) return json(deploymentView(replay), { status: deploymentHttpStatus(replay) });
		const { credentials, repository } = await machineDeploymentResources(db, app, event.platform);
		const { record } = await runRouteDeployment({
			db,
			platform: event.platform!,
			user,
			app,
			repository,
			credentials,
			requestOrigin: event.url.origin,
			commit: body.commit,
			idempotencyKey,
			machineCredentialId: credential.id
		});
		return json(deploymentView(record), { status: deploymentHttpStatus(record) });
	} catch (error) {
		return machineErrorResponse(error);
	}
};
