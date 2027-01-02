import { getAppRepository, type AppRepository } from './git/control-plane';
import { GitSourceError } from './git/model';
import { deployExactCommit, type ExactDeploymentContext } from './exact-deployment';
import type { DeploymentCredentials } from './worker-deployment';
import {
	createDeployment,
	type CreateDeploymentInput,
	type DeploymentRecord
} from './deployment-service';
import { d1DeploymentStore, markRepositoryDeployedForRepository } from './deployment-store';

export function deploymentView(record: DeploymentRecord) {
	let details: unknown = null;
	if (record.details) {
		try {
			details = JSON.parse(record.details);
		} catch {
			details = null;
		}
	}
	const success = record.status === 'succeeded';
	const deployed = success || record.status === 'partial'
		? true
		: ['pending', 'running', 'unknown'].includes(record.status)
			? null
			: false;
	return {
		id: record.id,
		appId: record.appId,
		status: record.status,
		stage: record.stage,
		repository: record.repository,
		commit: record.commit,
		revision: record.commit,
		rollbackOf: record.rollbackOf,
		workerUrl: record.workerUrl,
		url: record.workerUrl ?? undefined,
		healthStatus: record.healthStatus ?? undefined,
		log: record.log,
		success,
		deployed,
		code: record.errorCode ?? undefined,
		issues: Array.isArray(details) ? details : undefined,
		error: record.errorCode
			? {
					code: record.errorCode,
					message: record.errorMessage ?? 'Deployment failed.',
					details
				}
			: null,
		createdAt: record.createdAt,
		startedAt: record.startedAt,
		finishedAt: record.finishedAt
	};
}

export function deploymentSummary(record: DeploymentRecord) {
	const view = deploymentView(record);
	return {
		...view,
		log: undefined,
		issues: undefined,
		error: view.error ? { code: view.error.code, message: view.error.message } : null
	};
}

export async function runRouteDeployment(input: {
	db: D1Database;
	platform: App.Platform;
	user: { id: string };
	gitHubUserId?: string;
	app: { id: string; kitchenId: string; subdomain: string | null };
	repository: AppRepository;
	credentials: DeploymentCredentials;
	requestOrigin: string;
	commit?: string;
	idempotencyKey: string;
	rollbackOf?: string;
	machineCredentialId?: string | null;
}) {
	const store = d1DeploymentStore(input.db);
	const execute: CreateDeploymentInput['execute'] = async (stage, record) => {
		// The route read the repository before lease acquisition. Re-read after
		// the lease is held; unlink/relink uses the same lock, so this identity
		// remains stable through clone, build, deploy, and metadata update.
		const current = await getAppRepository(input.db, input.app.id);
		if (
			!current ||
			current.owner !== input.repository.owner ||
			current.name !== input.repository.name ||
			current.branch !== input.repository.branch
		) {
			throw new GitSourceError(
				'The App repository changed before deployment started. Refresh and retry.',
				'REMOTE_CHANGED',
				409
			);
		}
		const context: ExactDeploymentContext = {
			db: input.db,
			platform: input.platform,
			user: input.user,
			gitHubUserId: input.gitHubUserId,
			app: input.app,
			credentials: input.credentials,
			requestOrigin: input.requestOrigin,
			commit: record.commit,
			get stage() {
				return stage.current;
			},
			set stage(value: string | undefined) {
				stage.current = value ?? 'unknown';
			}
		};
		return deployExactCommit(context, {
			getRepository: async () => current,
			markDeployed: async (db, _appId, commit) =>
				markRepositoryDeployedForRepository(db, current, commit)
		});
	};
	return createDeployment({
		store,
		app: input.app,
		user: input.user,
		machineCredentialId: input.machineCredentialId,
		repository: input.repository,
		commit: input.commit,
		idempotencyKey: input.idempotencyKey,
		rollbackOf: input.rollbackOf,
		execute
	});
}