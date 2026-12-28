import type { AppRepository } from './git/control-plane.ts';
import { validateCommit } from './git/model.ts';
import type { DeploymentRecord, DeploymentStore } from './deployment-service.ts';
import {
	acquireDeploymentLease,
	getDeploymentLease,
	releaseDeploymentLease,
	renewDeploymentLease
} from './deployment-lease.ts';

type DeploymentRow = {
	id: string;
	appId: string;
	kitchenId: string;
	userId: string;
	machineCredentialId: string | null;
	repositoryOwner: string;
	repositoryName: string;
	repositoryBranch: string;
	commitSha: string;
	idempotencyKey: string;
	rollbackOf: string | null;
	status: DeploymentRecord['status'];
	stage: string;
	workerUrl: string | null;
	healthStatus: number | null;
	log: string;
	errorCode: string | null;
	errorMessage: string | null;
	errorStatus: number | null;
	details: string | null;
	createdAt: string;
	startedAt: string | null;
	finishedAt: string | null;
};

const select = `
	SELECT id, app_id AS appId, kitchen_id AS kitchenId, user_id AS userId,
	 machine_credential_id AS machineCredentialId,
	 repository_owner AS repositoryOwner, repository_name AS repositoryName,
	 repository_branch AS repositoryBranch, commit_sha AS commitSha,
	 idempotency_key AS idempotencyKey, rollback_of AS rollbackOf,
	 status, stage, worker_url AS workerUrl, health_status AS healthStatus,
	 log, error_code AS errorCode, error_message AS errorMessage,
	 error_status AS errorStatus, details, created_at AS createdAt,
	 started_at AS startedAt, finished_at AS finishedAt
	FROM app_deployments`;

function view(row: DeploymentRow): DeploymentRecord {
	return {
		id: row.id,
		appId: row.appId,
		kitchenId: row.kitchenId,
		userId: row.userId,
		machineCredentialId: row.machineCredentialId,
		repository: {
			owner: row.repositoryOwner,
			name: row.repositoryName,
			branch: row.repositoryBranch
		},
		commit: row.commitSha,
		idempotencyKey: row.idempotencyKey,
		rollbackOf: row.rollbackOf,
		status: row.status,
		stage: row.stage,
		workerUrl: row.workerUrl,
		healthStatus: row.healthStatus,
		log: row.log,
		errorCode: row.errorCode,
		errorMessage: row.errorMessage,
		errorStatus: row.errorStatus,
		details: row.details,
		createdAt: row.createdAt,
		startedAt: row.startedAt,
		finishedAt: row.finishedAt
	};
}

function binds(record: DeploymentRecord) {
	return [
		record.id,
		record.appId,
		record.kitchenId,
		record.userId,
		record.machineCredentialId,
		record.repository.owner,
		record.repository.name,
		record.repository.branch,
		record.commit,
		record.idempotencyKey,
		record.rollbackOf,
		record.status,
		record.stage,
		record.workerUrl,
		record.healthStatus,
		record.log,
		record.errorCode,
		record.errorMessage,
		record.errorStatus,
		record.details,
		record.createdAt,
		record.startedAt,
		record.finishedAt
	];
}

export function d1DeploymentStore(db: D1Database): DeploymentStore {
	const find = async (where: string, ...values: unknown[]) => {
		const row = await db.prepare(`${select} ${where}`).bind(...values).first<DeploymentRow>();
		return row ? view(row) : null;
	};
	return {
		async insert(record) {
			await db
				.prepare(
					`INSERT INTO app_deployments (
					 id, app_id, kitchen_id, user_id, machine_credential_id,
					 repository_owner, repository_name, repository_branch, commit_sha,
					 idempotency_key, rollback_of, status, stage, worker_url, health_status,
					 log, error_code, error_message, error_status, details,
					 created_at, started_at, finished_at
					) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
				)
				.bind(...binds(record))
				.run();
		},
		async save(record, guard) {
			const statusPlaceholders = guard.expectedStatus.map(() => '?').join(', ');
			let sql = `UPDATE app_deployments SET
				 status = ?, stage = ?, worker_url = ?, health_status = ?, log = ?,
				 error_code = ?, error_message = ?, error_status = ?, details = ?,
				 started_at = ?, finished_at = ?
				 WHERE id = ? AND app_id = ? AND status IN (${statusPlaceholders})`;
			const values: unknown[] = [
				record.status,
				record.stage,
				record.workerUrl,
				record.healthStatus,
				record.log,
				record.errorCode,
				record.errorMessage,
				record.errorStatus,
				record.details,
				record.startedAt,
				record.finishedAt,
				record.id,
				record.appId,
				...guard.expectedStatus
			];
			if (guard.lease === 'required' || guard.lease === 'absent') {
				sql += ` AND ${guard.lease === 'required' ? 'EXISTS' : 'NOT EXISTS'} (
					SELECT 1 FROM app_deployment_locks
					WHERE app_deployment_locks.app_id = app_deployments.app_id
					AND app_deployment_locks.deployment_id = app_deployments.id
					AND app_deployment_locks.lease_expires_at > ?
				)`;
				values.push(new Date().toISOString());
			}
			const result = await db.prepare(sql).bind(...values).run();
			return result.meta.changes === 1;
		},
		findById: (appId, deploymentId) => find('WHERE app_id = ? AND id = ?', appId, deploymentId),
		findByIdempotencyKey: (appId, key) => find('WHERE app_id = ? AND idempotency_key = ?', appId, key),
		acquireLease: (appId, deploymentId, leaseMs) =>
			acquireDeploymentLease(db, appId, deploymentId, leaseMs),
		renewLease: (appId, deploymentId, leaseMs) =>
			renewDeploymentLease(db, appId, deploymentId, leaseMs),
		releaseLease: (appId, deploymentId) => releaseDeploymentLease(db, appId, deploymentId),
		getLease: (appId) => getDeploymentLease(db, appId),
		async list(appId, limit) {
			const result = await db
				.prepare(`${select} WHERE app_id = ? ORDER BY created_at DESC LIMIT ?`)
				.bind(appId, Math.max(1, Math.min(50, Math.floor(limit))))
				.all<DeploymentRow>();
			return result.results.map(view);
		}
	};
}

/** Repository-identity check complements the per-App active-attempt lock. */
export async function markRepositoryDeployedForRepository(
	db: D1Database,
	repository: Pick<AppRepository, 'appId' | 'owner' | 'name' | 'branch'>,
	commit: string
) {
	const sha = validateCommit(commit);
	const result = await db
		.prepare(
			`UPDATE app_repositories SET deployed_commit = ?, updated_at = ?
			 WHERE app_id = ? AND owner = ? AND name = ? AND branch = ?`
		)
		.bind(sha, new Date().toISOString(), repository.appId, repository.owner, repository.name, repository.branch)
		.run();
	return result.meta.changes === 1;
}
