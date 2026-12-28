import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { requireMachineAccess } from '$lib/server/machine-auth';
import { d1DeploymentStore } from '$lib/server/deployment-store';
import { DeploymentError, findDeployment } from '$lib/server/deployment-service';
import { deploymentView } from '$lib/server/deployment-route';
import { machineErrorResponse } from '$lib/server/machine-route';

export const GET: RequestHandler = async (event) => {
	try {
		const { db, app } = await requireMachineAccess(event, 'deployments:read');
		const record = await findDeployment(d1DeploymentStore(db), app.id, event.params.deploymentId);
		if (!record) throw new DeploymentError('Deployment not found.', 404, 'NOT_FOUND');
		return json(deploymentView(record));
	} catch (error) {
		return machineErrorResponse(error);
	}
};
