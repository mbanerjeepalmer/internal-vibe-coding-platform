import type { AppRepository } from './git/control-plane.ts';
import { GitSourceError, validateCommit } from './git/model.ts';
import { WorkerContractError } from './worker-deployment.ts';
import type { ExactDeploymentResult } from './exact-deployment.ts';
import { DeploymentError } from './deployment-errors.ts';
import {
	DEFAULT_HEARTBEAT_MS,
	DEFAULT_LEASE_MS,
	type DeploymentLease
} from './deployment-lease.ts';

export { DeploymentError } from './deployment-errors.ts';

export const DEPLOYMENT_LOG_LIMIT = 128 * 1024;
export const DEPLOYMENT_DETAILS_LIMIT = 16 * 1024;

export type DeploymentStatus = 'pending' | 'running' | 'succeeded' | 'failed' | 'partial' | 'unknown';

export type DeploymentRecord = {
	id: string;
	appId: string;
	kitchenId: string;
	userId: string;
	machineCredentialId: string | null;
	repository: { owner: string; name: string; branch: string };
	commit: string;
	idempotencyKey: string;
	rollbackOf: string | null;
	status: DeploymentStatus;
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

export type DeploymentSaveGuard = {
	expectedStatus: DeploymentStatus[];
	lease: 'required' | 'absent';
};

export type DeploymentStore = {
	insert(record: DeploymentRecord): Promise<void>;
	save(record: DeploymentRecord, guard: DeploymentSaveGuard): Promise<boolean>;
	findById(appId: string, deploymentId: string): Promise<DeploymentRecord | null>;
	findByIdempotencyKey(appId: string, key: string): Promise<DeploymentRecord | null>;
	list(appId: string, limit: number): Promise<DeploymentRecord[]>;
	acquireLease(appId: string, deploymentId: string, leaseMs: number): Promise<{ acquired: boolean; staleDeploymentId: string | null }>;
	renewLease(appId: string, deploymentId: string, leaseMs: number): Promise<boolean>;
	releaseLease(appId: string, deploymentId: string): Promise<void>;
	getLease(appId: string): Promise<DeploymentLease | null>;
};

export type CreateDeploymentInput = {
	store: DeploymentStore;
	app: { id: string; kitchenId: string };
	user: { id: string };
	machineCredentialId?: string | null;
	repository: Pick<AppRepository, 'owner' | 'name' | 'branch'>;
	commit?: string;
	idempotencyKey: string;
	rollbackOf?: string;
	leaseMs?: number;
	heartbeatMs?: number;
	execute: (
		stage: { current: string },
		record: DeploymentRecord
	) => Promise<ExactDeploymentResult>;
};

const now = () => new Date().toISOString();
const cap = (value: string, limit: number) => value.slice(-limit);
const active = (record: DeploymentRecord) => record.status === 'pending' || record.status === 'running';

function validIdempotencyKey(value: string) {
	return /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value);
}

function sameRepository(a: DeploymentRecord['repository'], b: DeploymentRecord['repository']) {
	return a.owner === b.owner && a.name === b.name && a.branch === b.branch;
}

function validLease(lease: DeploymentLease | null, deploymentId: string) {
	return lease?.deploymentId === deploymentId && Date.parse(lease.leaseExpiresAt) > Date.now();
}

async function reconcileDeployment(store: DeploymentStore, record: DeploymentRecord) {
	if (!active(record)) return record;
	const lease = await store.getLease(record.appId);
	if (validLease(lease, record.id)) return record;
	record.status = 'unknown';
	record.stage = 'leaseExpired';
	record.errorCode = 'DEPLOYMENT_INTERRUPTED';
	record.errorMessage = 'The attempt was interrupted; Worker side effects are unknown. Inspect the App before retrying.';
	record.errorStatus = 409;
	record.finishedAt = now();
	const saved = await store.save(record, {
		expectedStatus: ['pending', 'running'],
		lease: 'absent'
	});
	if (!saved) return (await store.findById(record.appId, record.id)) ?? record;
	return record;
}

export async function findDeployment(store: DeploymentStore, appId: string, deploymentId: string) {
	const record = await store.findById(appId, deploymentId);
	return record ? reconcileDeployment(store, record) : null;
}

export async function listDeployments(store: DeploymentStore, appId: string, limit: number) {
	const records = await store.list(appId, limit);
	return Promise.all(records.map((record) => reconcileDeployment(store, record)));
}

/** Return an earlier result before looking up mutable deploy resources. */
export async function findDeploymentReplay(input: {
	store: DeploymentStore;
	appId: string;
	userId: string;
	idempotencyKey: string;
	commit?: string;
	rollbackOf?: string;
}) {
	let record = await input.store.findByIdempotencyKey(input.appId, input.idempotencyKey);
	if (!record) return null;
	record = await reconcileDeployment(input.store, record);
	if (record.userId !== input.userId) {
		throw new DeploymentError('Idempotency-Key belongs to a different deployment user.', 403, 'IDEMPOTENCY_CONFLICT');
	}
	const rollbackMatches = input.rollbackOf !== undefined
		? record.rollbackOf === input.rollbackOf
		: record.rollbackOf === null;
	if (!rollbackMatches) {
		throw new DeploymentError('Idempotency-Key was already used for a different operation.', 409, 'IDEMPOTENCY_CONFLICT', record.id);
	}
	if (input.commit !== undefined) {
		let commit: string;
		try {
			commit = validateCommit(input.commit);
		} catch {
			throw new DeploymentError('Expected a full 40-character Git commit SHA.', 400, 'INVALID_COMMIT');
		}
		if (record.commit !== commit) {
			throw new DeploymentError('Idempotency-Key was already used for a different commit.', 409, 'IDEMPOTENCY_CONFLICT', record.id);
		}
	}
	return record;
}

function contractDetails(error: WorkerContractError) {
	const issues = error.issues.slice(0, 50).map((issue) => ({
		...issue,
		message: issue.message.slice(0, 1024),
		field: issue.field?.slice(0, 1024)
	}));
	while (issues.length && JSON.stringify(issues).length > DEPLOYMENT_DETAILS_LIMIT) issues.pop();
	return JSON.stringify(issues);
}

function publicGitMessage(error: GitSourceError) {
	const messages: Record<string, string> = {
		UNAUTHORIZED: 'GitHub authorization failed. Reconnect GitHub and check repository access.',
		NOT_FOUND: 'The repository, branch, or commit was not found. Check the linked repository and your access.',
		REMOTE_CHANGED: 'The remote branch changed. Refresh and resolve the change before retrying.',
		SYNC_REQUIRED: 'Link and sync a GitHub repository before deploying.',
		RESTART_REQUIRED: 'Restart the workspace before changing source modes.',
		WORKSPACE_DIRTY: 'The workspace has uncommitted changes. Commit or discard them before deploying.'
	};
	return messages[error.code] ?? `Git operation failed (${error.code}). Check the repository and try again.`;
}

/** Create, execute, and persist one exact deployment attempt under a recoverable lease. */
export async function createDeployment(input: CreateDeploymentInput) {
	if (!validIdempotencyKey(input.idempotencyKey)) {
		throw new DeploymentError(
			'Idempotency-Key must be 1–128 characters using letters, numbers, dot, underscore, colon, or hyphen.',
			400,
			'INVALID_IDEMPOTENCY_KEY'
		);
	}
	let commit = input.commit ?? '';
	let rollbackOf: string | null = null;
	if (input.rollbackOf) {
		const original = await findDeployment(input.store, input.app.id, input.rollbackOf);
		if (!original) throw new DeploymentError('Original deployment not found.', 404, 'NOT_FOUND');
		if (original.status !== 'succeeded') {
			throw new DeploymentError('Only a successful deployment can be rolled back.', 409, 'ROLLBACK_NOT_SUCCESSFUL');
		}
		if (!sameRepository(original.repository, input.repository)) {
			throw new DeploymentError(
				'The App repository changed after the original deployment. Refusing an ambiguous rollback.',
				409,
				'REPOSITORY_CHANGED'
			);
		}
		commit = original.commit;
		rollbackOf = original.id;
	} else {
		try {
			commit = validateCommit(commit);
		} catch {
			throw new DeploymentError('Expected a full 40-character Git commit SHA.', 400, 'INVALID_COMMIT');
		}
	}

	const existing = await findDeploymentReplay({
		store: input.store,
		appId: input.app.id,
		userId: input.user.id,
		idempotencyKey: input.idempotencyKey,
		commit: input.rollbackOf ? undefined : commit,
		rollbackOf: input.rollbackOf
	});
	if (existing) {
		if (!sameRepository(existing.repository, input.repository)) {
			throw new DeploymentError('Idempotency-Key belongs to a different repository.', 409, 'IDEMPOTENCY_CONFLICT', existing.id);
		}
		return { record: existing, replay: true as const };
	}

	const record: DeploymentRecord = {
		id: crypto.randomUUID(),
		appId: input.app.id,
		kitchenId: input.app.kitchenId,
		userId: input.user.id,
		machineCredentialId: input.machineCredentialId ?? null,
		repository: {
			owner: input.repository.owner,
			name: input.repository.name,
			branch: input.repository.branch
		},
		commit,
		idempotencyKey: input.idempotencyKey,
		rollbackOf,
		status: 'pending',
		stage: 'queued',
		workerUrl: null,
		healthStatus: null,
		log: '',
		errorCode: null,
		errorMessage: null,
		errorStatus: null,
		details: null,
		createdAt: now(),
		startedAt: null,
		finishedAt: null
	};
	const leaseMs = input.leaseMs ?? DEFAULT_LEASE_MS;
	const heartbeatMs = input.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
	const acquisition = await input.store.acquireLease(record.appId, record.id, leaseMs);
	if (!acquisition.acquired) {
		if (acquisition.staleDeploymentId) {
			throw new DeploymentError(
				'The previous deployment was interrupted. Inspect it and explicitly recover the lease before retrying.',
				409,
				'DEPLOYMENT_INTERRUPTED',
				acquisition.staleDeploymentId
			);
		}
		const lease = await input.store.getLease(record.appId);
		throw new DeploymentError(
			`Another deployment is already in progress for this App${lease ? ` (${lease.deploymentId})` : ''}.`,
			409,
			'DEPLOYMENT_IN_PROGRESS',
			lease?.deploymentId
		);
	}

	let heartbeat: ReturnType<typeof setInterval> | undefined;
	let leaseLost = false;
	let renewing = false;
	const renew = async () => {
		if (renewing) return;
		renewing = true;
		try {
			const renewed = await input.store.renewLease(record.appId, record.id, leaseMs);
			if (!renewed) leaseLost = true;
		} catch {
			leaseLost = true;
		} finally {
			renewing = false;
		}
	};
	try {
		await input.store.insert(record);
		heartbeat = setInterval(() => void renew(), heartbeatMs);
		record.status = 'running';
		record.stage = 'repository';
		record.startedAt = now();
		const runningSaved = await input.store.save(record, { expectedStatus: ['pending'], lease: 'required' });
		if (!runningSaved) throw new DeploymentError('Deployment lease was lost before startup.', 409, 'DEPLOYMENT_INTERRUPTED', record.id);
		const stage = { current: 'repository' };
		try {
			const result = await input.execute(stage, record);
			const succeeded = result.success;
			record.status = succeeded ? 'succeeded' : result.deployed ? 'partial' : 'failed';
			record.stage = succeeded ? 'complete' : stage.current;
			record.workerUrl = result.url ?? null;
			record.healthStatus = result.healthStatus ?? null;
			record.log = cap(result.log, DEPLOYMENT_LOG_LIMIT);
			record.errorCode = succeeded ? null : result.deployed ? 'DEPLOYMENT_PARTIAL' : 'DEPLOYMENT_FAILED';
			record.errorMessage = succeeded
				? null
				: result.deployed
					? 'The Worker deployed, but a later step failed. Inspect the log; no rollback is implied.'
					: 'Deployment failed. Inspect the log for the failed step.';
			record.errorStatus = succeeded ? null : 502;
		} catch (error) {
			record.status = 'failed';
			record.stage = stage.current;
			if (error instanceof DeploymentError) {
				record.errorCode = error.code;
				record.errorMessage = error.message;
				record.errorStatus = error.status;
				record.log = cap(error.message, DEPLOYMENT_LOG_LIMIT);
			} else if (error instanceof WorkerContractError) {
				record.errorCode = 'CONTRACT_INVALID';
				record.errorMessage = error.message;
				record.errorStatus = 422;
				record.details = contractDetails(error);
				record.log = cap(error.message, DEPLOYMENT_LOG_LIMIT);
			} else if (error instanceof GitSourceError) {
				record.errorCode = error.code;
				record.errorMessage = publicGitMessage(error);
				record.errorStatus = error.status;
				record.log = cap(record.errorMessage, DEPLOYMENT_LOG_LIMIT);
			} else {
				const errorName = error && typeof error === 'object' && 'constructor' in error
					? error.constructor.name
					: 'Error';
				console.error(`Deployment failed at stage ${stage.current} (${errorName})`);
				record.errorCode = 'API_ERROR';
				record.errorMessage = 'The deployment failed unexpectedly.';
				record.errorStatus = 500;
				record.log = 'The deployment failed unexpectedly.';
			}
		}
		record.finishedAt = now();
		const lease = await input.store.getLease(record.appId);
		if (leaseLost || !validLease(lease, record.id)) {
			leaseLost = true;
			const current = await input.store.findById(record.appId, record.id);
			return { record: current ? await reconcileDeployment(input.store, current) : record, replay: false as const };
		}
		const saved = await input.store.save(record, { expectedStatus: ['running'], lease: 'required' });
		if (!saved) {
			const current = await input.store.findById(record.appId, record.id);
			return { record: current ? await reconcileDeployment(input.store, current) : record, replay: false as const };
		}
		return { record, replay: false as const };
	} catch (error) {
		if (error instanceof DeploymentError) {
			if (error.code === 'DEPLOYMENT_INTERRUPTED') leaseLost = true;
			throw error;
		}
		if (!/unique|constraint/i.test(String(error))) throw error;
		const existing = await findDeploymentReplay({
			store: input.store,
			appId: record.appId,
			userId: record.userId,
			idempotencyKey: record.idempotencyKey,
			commit: record.rollbackOf ? undefined : record.commit,
			rollbackOf: record.rollbackOf ?? undefined
		});
		if (existing) {
			if (!sameRepository(existing.repository, record.repository)) {
				throw new DeploymentError('Idempotency-Key belongs to a different repository.', 409, 'IDEMPOTENCY_CONFLICT', existing.id);
			}
			return { record: existing, replay: true as const };
		}
		throw new DeploymentError(
			'Concurrent deployment state changed. Retry with the same Idempotency-Key.',
			409,
			'DEPLOYMENT_CONFLICT',
			record.id
		);
	} finally {
		if (heartbeat) clearInterval(heartbeat);
		if (!leaseLost) {
			const lease = await input.store.getLease(record.appId).catch(() => null);
			if (validLease(lease, record.id)) {
				await input.store.releaseLease(record.appId, record.id).catch(() => {});
			}
		}
	}
}

export function deploymentHttpStatus(record: DeploymentRecord) {
	if (record.status === 'pending' || record.status === 'running' || record.status === 'unknown') return 409;
	if (record.status === 'succeeded') return 200;
	return record.errorStatus ?? 502;
}
