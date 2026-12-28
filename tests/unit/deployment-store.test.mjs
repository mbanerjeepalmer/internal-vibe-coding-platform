import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFile } from 'node:fs/promises';
import { d1DeploymentStore, markRepositoryDeployedForRepository } from '../../src/lib/server/deployment-store.ts';
import { recoverDeploymentLease, withDeploymentLease } from '../../src/lib/server/deployment-lease.ts';

function database() {
	const sqlite = new DatabaseSync(':memory:');
	const d1 = {
		prepare(sql) {
			let values = [];
			return {
				sql,
				bind(...bound) {
					values = bound;
					return this;
				},
				async run() {
					const result = sqlite.prepare(sql).run(...values);
					return { meta: { changes: Number(result.changes) } };
				},
				async first() {
					return sqlite.prepare(sql).get(...values) ?? null;
				},
				async all() {
					return { results: sqlite.prepare(sql).all(...values) };
				}
			};
		},
		async batch(statements) {
			const results = [];
			for (const statement of statements) {
				results.push(/^\s*SELECT/i.test(statement.sql) ? await statement.all() : await statement.run());
			}
			return results;
		}
	};
	return { sqlite, d1 };
}

function record(overrides = {}) {
	const timestamp = new Date().toISOString();
	return {
		id: 'deployment-1',
		appId: 'app-1',
		kitchenId: 'kitchen-1',
		userId: 'user-1',
		machineCredentialId: null,
		repository: { owner: 'owner', name: 'repo', branch: 'main' },
		commit: 'a'.repeat(40),
		idempotencyKey: 'key-1',
		rollbackOf: null,
		status: 'pending',
		stage: 'queued',
		workerUrl: null,
		healthStatus: null,
		log: '',
		errorCode: null,
		errorMessage: null,
		errorStatus: null,
		details: null,
		createdAt: timestamp,
		startedAt: null,
		finishedAt: null,
		...overrides
	};
}

test('D1 deployment store persists attempts and enforces lease/idempotency uniqueness', async () => {
	const { sqlite, d1 } = database();
	const schema = await readFile(new URL('../../migrations/0015_machine_deployment_target.sql', import.meta.url), 'utf8');
	sqlite.exec(schema);
	sqlite.exec('PRAGMA foreign_keys = OFF;');
	const store = d1DeploymentStore(d1);
	const pending = record();
	assert.equal((await store.acquireLease('app-1', pending.id, 1000)).acquired, true);
	await store.insert(pending);
	assert.equal((await store.findById('app-1', pending.id)).status, 'pending');
	assert.equal((await store.findByIdempotencyKey('app-1', 'key-1')).id, pending.id);
	assert.equal((await store.getLease('app-1')).deploymentId, pending.id);

	pending.status = 'running';
	pending.startedAt = new Date().toISOString();
	await store.save(pending, { expectedStatus: ['pending'], lease: 'required' });
	assert.equal((await store.findById('app-1', pending.id)).status, 'running');
	assert.equal((await store.acquireLease('app-1', 'deployment-2', 1000)).acquired, false);
	await assert.rejects(() => store.insert(record({ id: 'deployment-3' })), /UNIQUE/);

	pending.status = 'succeeded';
	pending.stage = 'complete';
	pending.workerUrl = 'https://vibe-app.example.workers.dev';
	pending.healthStatus = 200;
	pending.log = 'deployed';
	pending.finishedAt = new Date().toISOString();
	await store.save(pending, { expectedStatus: ['running'], lease: 'required' });
	await store.releaseLease('app-1', pending.id);
	assert.equal((await store.getLease('app-1')), null);
	const completed = await store.findById('app-1', pending.id);
	assert.equal(completed.status, 'succeeded');
	assert.equal(completed.commit, 'a'.repeat(40));
	assert.equal(completed.repository.branch, 'main');
	assert.equal(completed.workerUrl, 'https://vibe-app.example.workers.dev');
	assert.equal((await store.list('app-1', 20)).length, 1);

	await store.insert(record({ id: 'deployment-2', idempotencyKey: 'key-2', status: 'succeeded', stage: 'complete' }));
	assert.equal((await store.list('app-1', 20)).length, 2);
	sqlite.close();
});

test('an expired lease requires explicit recovery', async () => {
	const { sqlite, d1 } = database();
	const schema = await readFile(new URL('../../migrations/0015_machine_deployment_target.sql', import.meta.url), 'utf8');
	sqlite.exec(schema);
	sqlite.exec('PRAGMA foreign_keys = OFF;');
	const store = d1DeploymentStore(d1);
	const interrupted = record({ status: 'running' });
	await store.insert(interrupted);
	await store.acquireLease('app-1', interrupted.id, 10);
	await new Promise((resolve) => setTimeout(resolve, 20));
	const acquisition = await store.acquireLease('app-1', 'deployment-new', 1000);
	assert.equal(acquisition.acquired, false);
	assert.equal(acquisition.staleDeploymentId, interrupted.id);
	await assert.rejects(
		() => recoverDeploymentLease(d1, 'app-1', interrupted.id, 'not-confirmed'),
		(error) => error.code === 'CONFIRMATION_REQUIRED'
	);
	await recoverDeploymentLease(d1, 'app-1', interrupted.id, 'inspect-worker');
	assert.equal((await store.findById('app-1', interrupted.id)).status, 'unknown');
	assert.equal((await store.findById('app-1', interrupted.id)).errorCode, 'DEPLOYMENT_INTERRUPTED');
	assert.equal((await store.getLease('app-1')), null);
	assert.equal((await store.acquireLease('app-1', 'deployment-new', 1000)).acquired, true);
	await store.releaseLease('app-1', 'deployment-new');
	sqlite.close();
});

test('legacy operations share the lease and release it afterward', async () => {
	const { sqlite, d1 } = database();
	const schema = await readFile(new URL('../../migrations/0015_machine_deployment_target.sql', import.meta.url), 'utf8');
	sqlite.exec(schema);
	sqlite.exec('PRAGMA foreign_keys = OFF;');
	let release;
	let markStarted;
	const started = new Promise((resolve) => { markStarted = resolve; });
	const first = withDeploymentLease(d1, 'app-1', async () => {
		markStarted();
		await new Promise((resolve) => { release = resolve; });
		return 'done';
	});
	await started;
	await assert.rejects(
		() => withDeploymentLease(d1, 'app-1', async () => 'concurrent'),
		(error) => error.code === 'DEPLOYMENT_IN_PROGRESS' && error.status === 409
	);
	release();
	assert.equal(await first, 'done');
	assert.equal(await d1DeploymentStore(d1).getLease('app-1'), null);
	sqlite.close();
});

test('legacy cleanup retains an expired lock for explicit recovery', async () => {
	const { sqlite, d1 } = database();
	const schema = await readFile(new URL('../../migrations/0015_machine_deployment_target.sql', import.meta.url), 'utf8');
	sqlite.exec(schema);
	sqlite.exec('PRAGMA foreign_keys = OFF;');
	let deploymentId;
	await assert.rejects(
		() => withDeploymentLease(d1, 'app-1', async (id) => {
			deploymentId = id;
			await new Promise((resolve) => setTimeout(resolve, 5));
		}, { leaseMs: 1, heartbeatMs: 10_000 }),
		(error) => error.code === 'DEPLOYMENT_INTERRUPTED'
	);
	assert.equal((await d1DeploymentStore(d1).getLease('app-1')).deploymentId, deploymentId);
	await d1DeploymentStore(d1).releaseLease('app-1', deploymentId);
	sqlite.close();
});

test('deployed revision updates require the same repository identity', async () => {
	const { sqlite, d1 } = database();
	sqlite.exec(`CREATE TABLE app_repositories (
		app_id TEXT PRIMARY KEY,
		owner TEXT NOT NULL,
		name TEXT NOT NULL,
		branch TEXT NOT NULL,
		deployed_commit TEXT,
		updated_at TEXT
	);`);
	sqlite.prepare('INSERT INTO app_repositories (app_id, owner, name, branch) VALUES (?, ?, ?, ?)')
		.run('app-1', 'owner', 'repo', 'main');
	const repository = { appId: 'app-1', owner: 'owner', name: 'repo', branch: 'main' };
	assert.equal(await markRepositoryDeployedForRepository(d1, repository, 'a'.repeat(40)), true);
	assert.equal(
		sqlite.prepare('SELECT deployed_commit FROM app_repositories WHERE app_id = ?').get('app-1').deployed_commit,
		'a'.repeat(40)
	);
	assert.equal(await markRepositoryDeployedForRepository(d1, { ...repository, branch: 'other' }, 'b'.repeat(40)), false);
	assert.equal(
		sqlite.prepare('SELECT deployed_commit FROM app_repositories WHERE app_id = ?').get('app-1').deployed_commit,
		'a'.repeat(40)
	);
	sqlite.close();
});
