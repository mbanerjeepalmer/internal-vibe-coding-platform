import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { requireMachineAccess } from '$lib/server/machine-auth';
import { deploymentHttpStatus, findDeploymentReplay } from '$lib/server/deployment-service';
import { d1DeploymentStore } from '$lib/server/deployment-store';
import { deploymentView, runRouteDeployment } from '$lib/server/deployment-route';
import {
	machineDeploymentResources,
	machineErrorResponse,
	requiredIdempotencyKey
} from '$lib/server/machine-route';

/** Redeploy the original Worker SHA. D1 data and secrets are not rolled back. */
export const POST: RequestHandler = async (event) => {
	try {
		const { db, app, user, credential } = await requireMachineAccess(event, 'deployments:write');
		const idempotencyKey = requiredIdempotencyKey(event.request);
		const replay = await findDeploymentReplay({
			store: d1DeploymentStore(db),
			appId: app.id,
			userId: user.id,
			idempotencyKey,
			rollbackOf: event.params.deploymentId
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
			idempotencyKey,
			rollbackOf: event.params.deploymentId,
			machineCredentialId: credential.id
		});
		return json(deploymentView(record), { status: deploymentHttpStatus(record) });
	} catch (error) {
		return machineErrorResponse(error);
	}
};
