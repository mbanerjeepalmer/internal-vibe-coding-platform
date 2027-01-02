import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
	createDeployment,
	DeploymentError,
	deploymentHttpStatus,
	findDeployment,
	findDeploymentReplay
} from '../../src/lib/server/deployment-service.ts';
import { WorkerContractError } from '../../src/lib/server/worker-deployment.ts';
import { GitSourceError } from '../../src/lib/server/git/model.ts';

const COMMIT = 'a'.repeat(40);
const OTHER_COMMIT = 'b'.repeat(40);
const URL = 'https://vibe-app.vibe.kitchen';

function fixture() {
	const records = [];
	const states = [];
	let lease = null;
	const copy = (record) => structuredClone(record);
	const store = {
		async insert(record) {
			if (records.some((item) => item.idempotencyKey === record.idempotencyKey)) {
				throw new Error('unique idempotency key');
			}
			records.push(copy(record));
			states.push(record.status);
		},
		async save(record, guard) {
			const index = records.findIndex((item) => item.id === record.id);
			assert.notEqual(index, -1);
			const current = records[index];
			if (!guard.expectedStatus.includes(current.status)) return false;
			const leaseValid = lease && lease.deploymentId === record.id && Date.parse(lease.leaseExpiresAt) > Date.now();
			if (guard.lease === 'required' && !leaseValid) return false;
			if (guard.lease === 'absent' && leaseValid) return false;
			records[index] = copy(record);
			states.push(record.status);
			return true;
		},
		async findById(appId, id) {
			const record = records.find((item) => item.appId === appId && item.id === id);
			return record ? copy(record) : null;
		},
		async findByIdempotencyKey(appId, key) {
			const record = records.find((item) => item.appId === appId && item.idempotencyKey === key);
			return record ? copy(record) : null;
		},
		async list(appId) {
			return records.filter((item) => item.appId === appId).map(copy);
		},
		async acquireLease(appId, deploymentId, leaseMs) {
			if (lease) {
				const staleDeploymentId = lease.deploymentId !== deploymentId && Date.parse(lease.leaseExpiresAt) <= Date.now()
					? lease.deploymentId
					: null;
				return { acquired: false, staleDeploymentId };
			}
			lease = {
				appId,
				deploymentId,
				leaseExpiresAt: new Date(Date.now() + leaseMs).toISOString()
			};
			return { acquired: true, staleDeploymentId: null };
		},
		async renewLease(appId, deploymentId, leaseMs) {
			if (!lease || lease.deploymentId !== deploymentId || Date.parse(lease.leaseExpiresAt) <= Date.now()) {
				return false;
			}
			lease.leaseExpiresAt = new Date(Date.now() + leaseMs).toISOString();
			return true;
		},
		async releaseLease(appId, deploymentId) {
			if (lease?.deploymentId === deploymentId) lease = null;
		},
		async getLease() {
			return lease ? { ...lease } : null;
		},
		expireLease() {
			assert.ok(lease, 'test lease must exist');
			lease.leaseExpiresAt = new Date(Date.now() - 1000).toISOString();
		}
	};
	return { store, records, states };
}

function input(store, overrides = {}) {
	return {
		store,
		app: { id: 'app', kitchenId: 'kitchen' },
		user: { id: 'user' },
		repository: { owner: 'owner', name: 'repo', branch: 'main' },
		commit: COMMIT,
		idempotencyKey: 'deploy-1',
		execute: async (stage, record) => {
			stage.current = 'runner';
			return {
				success: true,
				deployed: true,
				log: 'deployed',
				url: URL,
				revision: record.commit,
				healthStatus: 200
			};
		},
		...overrides
	};
}

test('successful attempts persist pending, running, and succeeded transitions', async () => {
	const { store, records, states } = fixture();
	const { record, replay } = await createDeployment(input(store));
	assert.equal(replay, false);
	assert.equal(record.status, 'succeeded');
	assert.equal(record.stage, 'complete');
	assert.equal(record.workerUrl, URL);
	assert.equal(record.healthStatus, 200);
	assert.equal(record.errorCode, null);
	assert.ok(record.startedAt);
	assert.ok(record.finishedAt);
	assert.deepEqual(states, ['pending', 'running', 'succeeded']);
	assert.equal(records.length, 1);
	assert.equal(deploymentHttpStatus(record), 200);
});

test('idempotent replay returns the attempt without executing again', async () => {
	const { store, records } = fixture();
	let executions = 0;
	const deployment = input(store, {
		execute: async (stage, record) => {
			executions += 1;
			stage.current = 'runner';
			return { success: true, deployed: true, log: 'ok', url: URL, revision: record.commit };
		}
	});
	const first = await createDeployment(deployment);
	const second = await createDeployment(deployment);
	assert.equal(first.replay, false);
	assert.equal(second.replay, true);
	assert.equal(second.record.id, first.record.id);
	assert.equal(executions, 1);
	assert.equal(records.length, 1);
});

test('reusing a key for a different commit is rejected', async () => {
	const { store } = fixture();
	await createDeployment(input(store));
	await assert.rejects(
		() => createDeployment(input(store, { commit: OTHER_COMMIT })),
		(error) => error instanceof DeploymentError && error.code === 'IDEMPOTENCY_CONFLICT' && error.status === 409
	);
});

test('a different key cannot overtake an active deployment', async () => {
	const { store } = fixture();
	let release;
	let started;
	const startedPromise = new Promise((resolve) => { started = resolve; });
	const first = createDeployment(input(store, {
		execute: async () => {
			started();
			return new Promise((resolve) => {
				release = () => resolve({ success: true, deployed: true, log: 'ok', url: URL, revision: COMMIT });
			});
		}
	}));
	await startedPromise;
	await assert.rejects(
		() => createDeployment(input(store, { idempotencyKey: 'deploy-2' })),
		(error) => error instanceof DeploymentError && error.code === 'DEPLOYMENT_IN_PROGRESS' && error.status === 409
	);
	release();
	await first;
});

test('an expired lease requires recovery and a stale execution cannot overwrite the new attempt', async () => {
	const { store, records } = fixture();
	let releaseFirst;
	let markStarted;
	const started = new Promise((resolve) => { markStarted = resolve; });
	const first = createDeployment(input(store, {
		idempotencyKey: 'first',
		leaseMs: 20,
		heartbeatMs: 10_000,
		execute: async () => {
			markStarted();
			return new Promise((resolve) => {
				releaseFirst = () => resolve({ success: true, deployed: true, log: 'stale', url: URL, revision: COMMIT });
			});
		}
	}));
	await started;
	await new Promise((resolve) => setTimeout(resolve, 30));
	await assert.rejects(
		() => createDeployment(input(store, {
			idempotencyKey: 'second',
			leaseMs: 1000,
			heartbeatMs: 10_000
		})),
		(error) => error instanceof DeploymentError && error.code === 'DEPLOYMENT_INTERRUPTED'
	);
	const interrupted = await findDeployment(store, 'app', records[0].id);
	assert.equal(interrupted.status, 'unknown');
	await store.releaseLease('app', records[0].id); // explicit operator recovery
	const second = await createDeployment(input(store, {
		idempotencyKey: 'second',
		leaseMs: 1000,
		heartbeatMs: 10_000
	}));
	assert.equal(second.record.status, 'succeeded');
	releaseFirst();
	const firstResult = await first;
	assert.equal(firstResult.record.status, 'unknown');
	assert.equal(firstResult.record.errorCode, 'DEPLOYMENT_INTERRUPTED');
	assert.equal(records.find((record) => record.id === firstResult.record.id).status, 'unknown');
	assert.equal(records.find((record) => record.id === second.record.id).status, 'succeeded');
	assert.equal(deploymentHttpStatus(firstResult.record), 409);
});

test('partial deployment remains visible and is not marked successful', async () => {
	const { store } = fixture();
	const { record } = await createDeployment(input(store, {
		execute: async (stage) => {
			stage.current = 'healthCheck';
			return { success: false, deployed: true, log: 'smoke failed', url: URL, revision: COMMIT, healthStatus: 503 };
		}
	}));
	assert.equal(record.status, 'partial');
	assert.equal(record.errorCode, 'DEPLOYMENT_PARTIAL');
	assert.equal(record.healthStatus, 503);
	assert.equal(deploymentHttpStatus(record), 502);
});

test('contract and Git failures preserve safe structured errors', async () => {
	const contractFixture = fixture();
	const contract = await createDeployment(input(contractFixture.store, {
		execute: async () => {
			throw new WorkerContractError([{ code: 'BAD_CONFIG', message: 'Bad config', field: 'wrangler.jsonc' }]);
		}
	}));
	assert.equal(contract.record.status, 'failed');
	assert.equal(contract.record.errorCode, 'CONTRACT_INVALID');
	assert.equal(contract.record.errorStatus, 422);
	assert.match(contract.record.details, /BAD_CONFIG/);
	assert.equal(deploymentHttpStatus(contract.record), 422);

	const gitFixture = fixture();
	const git = await createDeployment(input(gitFixture.store, {
		execute: async () => { throw new GitSourceError('Repository missing', 'NOT_FOUND', 404); }
	}));
	assert.equal(git.record.errorCode, 'NOT_FOUND');
	assert.equal(git.record.errorStatus, 404);
	assert.match(git.record.log, /repository, branch, or commit was not found/i);
	assert.equal(git.record.log.includes('Repository missing'), false);
});

test('access configuration failures preserve their safe structured error', async () => {
	const { store } = fixture();
	const { record } = await createDeployment(input(store, {
		execute: async () => {
			throw new DeploymentError('Automatic authentication could not be configured.', 502, 'ACCESS_CONFIGURATION_FAILED');
		}
	}));
	assert.equal(record.status, 'failed');
	assert.equal(record.errorCode, 'ACCESS_CONFIGURATION_FAILED');
	assert.equal(record.errorStatus, 502);
	assert.equal(record.errorMessage, 'Automatic authentication could not be configured.');
	assert.equal(deploymentHttpStatus(record), 502);
});

test('unexpected errors do not leak internal messages into the attempt', async (t) => {
	t.mock.method(console, 'error', () => {});
	const { store } = fixture();
	const { record } = await createDeployment(input(store, {
		execute: async () => { throw new Error('sensitive-internal-detail'); }
	}));
	assert.equal(record.status, 'failed');
	assert.equal(record.errorCode, 'API_ERROR');
	assert.equal(record.errorStatus, 500);
	assert.equal(record.log.includes('sensitive-internal-detail'), false);
	assert.equal(record.errorMessage.includes('sensitive-internal-detail'), false);
});

test('reconciliation cannot overwrite a concurrent success with a stale unknown snapshot', async () => {
	const { store, records } = fixture();
	let finish;
	let markStarted;
	const started = new Promise((resolve) => { markStarted = resolve; });
	const pending = createDeployment(input(store, {
		leaseMs: 10_000,
		heartbeatMs: 10_000,
		execute: async () => {
			markStarted();
			return new Promise((resolve) => {
				finish = () => resolve({ success: true, deployed: true, log: 'ok', url: URL, revision: COMMIT });
			});
		}
	}));
	await started;
	store.expireLease();
	const record = records[0];
	const originalSave = store.save;
	store.save = async (candidate, guard) => {
		if (guard.lease === 'absent') {
			record.status = 'succeeded';
			record.workerUrl = URL;
			await store.releaseLease('app', record.id);
		}
		return originalSave(candidate, guard);
	};
	const reconciled = await findDeploymentReplay({
		store,
		appId: 'app',
		userId: 'user',
		idempotencyKey: record.idempotencyKey,
		commit: record.commit
	});
	finish();
	await pending;
	assert.equal(reconciled.status, 'succeeded');
	assert.equal(reconciled.workerUrl, URL);
});

test('cleanup retains an expired lock for explicit recovery', async () => {
	const { store } = fixture();
	const { record } = await createDeployment(input(store, {
		leaseMs: 10_000,
		heartbeatMs: 10_000,
		execute: async () => {
			store.expireLease();
			return { success: true, deployed: true, log: 'late', url: URL, revision: COMMIT };
		}
	}));
	assert.equal(record.status, 'unknown');
	assert.equal((await store.getLease('app')).deploymentId, record.id);
	await store.releaseLease('app', record.id);
});

test('final save cannot overwrite an attempt marked unknown by a lease takeover', async () => {
	const { store, records } = fixture();
	const originalSave = store.save;
	store.save = async (candidate, guard) => {
		if (candidate.status === 'succeeded' && guard.lease === 'required') {
			const current = records.find((record) => record.id === candidate.id);
			current.status = 'unknown';
			await store.releaseLease('app', candidate.id);
		}
		return originalSave(candidate, guard);
	};
	const { record } = await createDeployment(input(store));
	assert.equal(record.status, 'unknown');
	assert.equal(records[0].status, 'unknown');
});

test('insert-conflict recovery revalidates user and payload before returning a record', async () => {
	const { store, records } = fixture();
	const originalInsert = store.insert;
	store.insert = async (candidate) => {
		records.push({
			...structuredClone(candidate),
			id: 'conflicting-winner',
			userId: 'someone-else',
			commit: OTHER_COMMIT,
			status: 'succeeded'
		});
		await originalInsert({ ...candidate, id: 'throw-away', idempotencyKey: 'another-key' });
		throw new Error('unique idempotency key');
	};
	await assert.rejects(
		() => createDeployment(input(store)),
		(error) => error instanceof DeploymentError && error.code === 'IDEMPOTENCY_CONFLICT'
	);
});

test('rollback redeploys the original SHA once and preserves its link', async () => {
	const { store, records } = fixture();
	const original = await createDeployment(input(store));
	let executions = 0;
	const rollback = input(store, {
		commit: undefined,
		idempotencyKey: 'rollback-1',
		rollbackOf: original.record.id,
		execute: async (stage, record) => {
			executions += 1;
			stage.current = 'runner';
			return { success: true, deployed: true, log: 'rolled back', url: URL, revision: record.commit };
		}
	});
	const first = await createDeployment(rollback);
	const second = await createDeployment(rollback);
	assert.equal(first.record.rollbackOf, original.record.id);
	assert.equal(first.record.commit, COMMIT);
	assert.equal(second.replay, true);
	assert.equal(executions, 1);
	assert.equal(records.length, 2);
});

test('rollback rejects failed originals and changed repository identity', async () => {
	const failedFixture = fixture();
	const failed = await createDeployment(input(failedFixture.store, {
		execute: async () => ({ success: false, deployed: false, log: 'failed', revision: COMMIT })
	}));
	await assert.rejects(
		() => createDeployment(input(failedFixture.store, {
			commit: undefined,
			idempotencyKey: 'rollback-failed',
			rollbackOf: failed.record.id
		})),
		(error) => error instanceof DeploymentError && error.code === 'ROLLBACK_NOT_SUCCESSFUL'
	);

	const changedFixture = fixture();
	const original = await createDeployment(input(changedFixture.store));
	await assert.rejects(
		() => createDeployment(input(changedFixture.store, {
			commit: undefined,
			idempotencyKey: 'rollback-changed',
			rollbackOf: original.record.id,
			repository: { owner: 'owner', name: 'repo', branch: 'other' }
		})),
		(error) => error instanceof DeploymentError && error.code === 'REPOSITORY_CHANGED'
	);
});
