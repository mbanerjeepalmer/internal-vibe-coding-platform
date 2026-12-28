import { DeploymentError } from './deployment-errors.ts';

export const DEFAULT_LEASE_MS = 5 * 60 * 1000;
export const DEFAULT_HEARTBEAT_MS = 60 * 1000;

export type DeploymentLease = {
	appId: string;
	deploymentId: string;
	leaseExpiresAt: string;
};

const leaseSelect = `
	SELECT app_id AS appId, deployment_id AS deploymentId, lease_expires_at AS leaseExpiresAt
	FROM app_deployment_locks`;

export async function getDeploymentLease(db: D1Database, appId: string): Promise<DeploymentLease | null> {
	return db.prepare(`${leaseSelect} WHERE app_id = ?`).bind(appId).first<DeploymentLease>();
}

/** Atomically acquire a free or expired lease and mark its previous attempt unknown. */
export async function acquireDeploymentLease(
	db: D1Database,
	appId: string,
	deploymentId: string,
	leaseMs = DEFAULT_LEASE_MS
) {
	const timestamp = new Date();
	const now = timestamp.toISOString();
	const expires = new Date(timestamp.getTime() + leaseMs).toISOString();
	const [previousResult, writeResult] = await db.batch([
		db.prepare(`${leaseSelect} WHERE app_id = ?`).bind(appId),
		db.prepare(
			`INSERT INTO app_deployment_locks (app_id, deployment_id, lease_expires_at)
			 VALUES (?, ?, ?)
			 ON CONFLICT(app_id) DO NOTHING`
		).bind(appId, deploymentId, expires)
	]);
	const previous = previousResult.results[0] as DeploymentLease | undefined;
	if (writeResult.meta.changes !== 1) {
		const staleDeploymentId = previous && previous.deploymentId !== deploymentId && Date.parse(previous.leaseExpiresAt) <= timestamp.getTime()
			? previous.deploymentId
			: null;
		return { acquired: false, staleDeploymentId };
	}
	return { acquired: true, staleDeploymentId: null };
}

export async function renewDeploymentLease(
	db: D1Database,
	appId: string,
	deploymentId: string,
	leaseMs = DEFAULT_LEASE_MS
) {
	const now = new Date();
	const expires = new Date(now.getTime() + leaseMs).toISOString();
	const result = await db.prepare(
		`UPDATE app_deployment_locks SET lease_expires_at = ?
		 WHERE app_id = ? AND deployment_id = ? AND lease_expires_at > ?`
	).bind(expires, appId, deploymentId, now.toISOString()).run();
	return result.meta.changes === 1;
}

export async function releaseDeploymentLease(db: D1Database, appId: string, deploymentId: string) {
	await db.prepare('DELETE FROM app_deployment_locks WHERE app_id = ? AND deployment_id = ?')
		.bind(appId, deploymentId)
		.run();
}

/** Explicit operator recovery after inspecting the interrupted Worker. */
export async function recoverDeploymentLease(
	db: D1Database,
	appId: string,
	deploymentId: string,
	confirmation: string
) {
	if (confirmation !== 'inspect-worker') {
		throw new DeploymentError('Type inspect-worker to confirm the interrupted Worker was inspected.', 400, 'CONFIRMATION_REQUIRED');
	}
	const now = new Date().toISOString();
	const [, , deleted] = await db.batch([
		db.prepare(`${leaseSelect} WHERE app_id = ?`).bind(appId),
		db.prepare(
			`UPDATE app_deployments SET
			 status = 'unknown', stage = 'leaseExpired', error_code = 'DEPLOYMENT_INTERRUPTED',
			 error_message = 'The attempt was interrupted; Worker side effects are unknown. Inspect the App before retrying.',
			 error_status = 409, finished_at = ?
			 WHERE id = ? AND app_id = ? AND status IN ('pending', 'running')
			 AND EXISTS (
			   SELECT 1 FROM app_deployment_locks
			   WHERE app_id = ? AND deployment_id = ? AND lease_expires_at <= ?
			 )`
		).bind(now, deploymentId, appId, appId, deploymentId, now),
		db.prepare(
			`DELETE FROM app_deployment_locks
			 WHERE app_id = ? AND deployment_id = ? AND lease_expires_at <= ?`
		).bind(appId, deploymentId, now)
	]);
	if (deleted.meta.changes !== 1) {
		throw new DeploymentError('Deployment is still active or its lease is already cleared.', 409, 'DEPLOYMENT_IN_PROGRESS', deploymentId);
	}
}

export async function withDeploymentLease<T>(
	db: D1Database,
	appId: string,
	operation: (deploymentId: string) => Promise<T>,
	options: { leaseMs?: number; heartbeatMs?: number } = {}
): Promise<T> {
	const deploymentId = `legacy:${crypto.randomUUID()}`;
	const leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS;
	const heartbeatMs = options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
	const lease = await acquireDeploymentLease(db, appId, deploymentId, leaseMs);
	if (!lease.acquired) {
		if (lease.staleDeploymentId) {
			throw new DeploymentError(
				'The previous deployment was interrupted. Inspect it and explicitly recover the lease before retrying.',
				409,
				'DEPLOYMENT_INTERRUPTED',
				lease.staleDeploymentId
			);
		}
		throw new DeploymentError('Another deployment is already in progress for this App.', 409, 'DEPLOYMENT_IN_PROGRESS');
	}
	let leaseLost = false;
	const heartbeat = setInterval(() => {
		void renewDeploymentLease(db, appId, deploymentId, leaseMs)
			.then((renewed) => { if (!renewed) leaseLost = true; })
			.catch(() => { leaseLost = true; });
	}, heartbeatMs);
	try {
		const result = await operation(deploymentId);
		const lease = await getDeploymentLease(db, appId);
		if (leaseLost || lease?.deploymentId !== deploymentId || Date.parse(lease.leaseExpiresAt) <= Date.now()) {
			leaseLost = true;
			throw new DeploymentError(
				'The deployment lease was lost; Worker side effects are unknown. Inspect the App before retrying.',
				409,
				'DEPLOYMENT_INTERRUPTED',
				deploymentId
			);
		}
		return result;
	} finally {
		clearInterval(heartbeat);
		if (!leaseLost) {
			const lease = await getDeploymentLease(db, appId).catch(() => null);
			if (lease?.deploymentId === deploymentId && Date.parse(lease.leaseExpiresAt) > Date.now()) {
				await releaseDeploymentLease(db, appId, deploymentId).catch(() => {});
			}
		}
	}
}
