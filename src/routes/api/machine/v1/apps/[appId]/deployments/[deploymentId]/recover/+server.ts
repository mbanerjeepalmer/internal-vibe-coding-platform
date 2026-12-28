import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { requireMachineAccess } from '$lib/server/machine-auth';
import { recoverDeploymentLease } from '$lib/server/deployment-lease';
import { DeploymentError, findDeployment } from '$lib/server/deployment-service';
import { d1DeploymentStore } from '$lib/server/deployment-store';
import { deploymentView } from '$lib/server/deployment-route';
import { machineErrorResponse } from '$lib/server/machine-route';

/** Explicit Head-Chef attestation that the interrupted Worker was inspected. */
export const POST: RequestHandler = async (event) => {
	try {
		const { db, app } = await requireMachineAccess(event, 'deployments:write');
		const body = (await event.request.json().catch(() => ({}))) as { confirm?: unknown };
		if (typeof body.confirm !== 'string') {
			throw new DeploymentError('Confirmation is required.', 400, 'CONFIRMATION_REQUIRED');
		}
		await recoverDeploymentLease(db, app.id, event.params.deploymentId, body.confirm);
		const record = await findDeployment(d1DeploymentStore(db), app.id, event.params.deploymentId);
		if (!record) {
			// Legacy workspace operations use synthetic lease ids and do not have
			// app_deployments rows. Recovery still succeeded; report that plainly.
			return json({ id: event.params.deploymentId, appId: app.id, status: 'unknown', recovered: true });
		}
		return json(deploymentView(record));
	} catch (error) {
		return machineErrorResponse(error);
	}
};
