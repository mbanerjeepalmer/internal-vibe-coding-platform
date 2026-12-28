import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkDeployedWorker, deployExactCommit } from '../../src/lib/server/exact-deployment.ts';
import { WorkerContractError } from '../../src/lib/server/worker-deployment.ts';
import { GitSourceError } from '../../src/lib/server/git/model.ts';
import { DeploymentError } from '../../src/lib/server/deployment-errors.ts';
import { parseGzipTarArchive } from '../../src/lib/server/git/archive.ts';

const APP_ID = '13d9fc52-4049-437e-87f2-82c125c950ad';
const COMMIT = 'a'.repeat(40);
const BASE = 'b'.repeat(40);
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const bytes = (value) => encoder.encode(value);

function repository() {
  return {
    appId: APP_ID,
    owner: 'owner',
    repo: 'repo',
    name: 'repo',
    branch: 'main',
    baseCommit: BASE,
    remoteCommit: COMMIT,
    deployedCommit: null,
    linkedBy: 'chef',
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString()
  };
}

function validFiles() {
  return [
    {
      path: 'wrangler.jsonc',
      mode: '100644',
      data: bytes(JSON.stringify({
        name: 'repository-local',
        main: 'index.js',
        compatibility_date: '2026-12-27',
        d1_databases: [{ binding: 'DB', database_name: 'local', database_id: 'local', migrations_dir: 'migrations' }]
      }))
    },
    { path: 'index.js', mode: '100644', data: bytes('export default { fetch() { return new Response("ok"); } };') }
  ];
}

function context() {
  return {
    db: {},
    platform: { env: { SECRET_ENCRYPTION_KEY: 'test-key' } },
    user: { id: 'user' },
    app: { id: APP_ID, kitchenId: 'kitchen' },
    credentials: { CLOUDFLARE_API_TOKEN: 'token', CLOUDFLARE_ACCOUNT_ID: 'account' },
    requestOrigin: 'https://vibe.kitchen',
    commit: COMMIT
  };
}

function fixture(overrides = {}) {
  const calls = [];
  const runnerInput = [];
  const marked = [];
  const defaults = {
    getRepository: async () => repository(),
    loadCommit: async () => {
      calls.push('load');
      return validFiles();
    },
    getStorage: async () => {
      calls.push('storage');
      return { databaseId: 'db-id', databaseName: 'db-name' };
    },
    getSecrets: async () => {
      calls.push('secrets');
      return { API_KEY: 'runtime-secret' };
    },
    ensureAccess: async () => {
      calls.push('access');
      return 'access-app';
    },
    getRunner: () => ({
      deploy: async (input) => {
        calls.push('runner');
        runnerInput.push(input);
        return {
          success: true,
          deployed: true,
          log: 'deployed',
          url: 'https://vibe-app.example.workers.dev'
        };
      }
    }),
    healthCheck: async () => {
      calls.push('health');
      return { ok: true, status: 200 };
    },
    markDeployed: async (_db, _appId, commit) => {
      calls.push('mark');
      marked.push(commit);
      return true;
    },
    cacheWorkerId: async () => {
      calls.push('cache');
    }
  };
  return { calls, runnerInput, marked, overrides: { ...defaults, ...overrides } };
}

test('exact deployment validates, uses platform targets, and records the requested SHA', async () => {
  const { calls, runnerInput, marked, overrides } = fixture();
  const result = await deployExactCommit(context(), overrides);
  assert.equal(result.success, true, result.log);
  assert.equal(result.revision, COMMIT);
  assert.equal(result.url, `https://vibe-${APP_ID}.vibe.kitchen`);
  assert.equal(result.healthStatus, 200);
  assert.deepEqual(marked, [COMMIT]);
  assert.notEqual(marked[0], BASE);
  assert.deepEqual(calls, ['load', 'secrets', 'access', 'storage', 'runner', 'health', 'mark', 'cache']);

  assert.equal(runnerInput.length, 1);
  const input = runnerInput[0];
  const config = JSON.parse(input.deploymentConfig);
  assert.equal(config.name, `vibe-${APP_ID}`);
  assert.equal(config.workers_dev, false);
  assert.equal(config.preview_urls, false);
  assert.deepEqual(config.routes, [{ pattern: `vibe-${APP_ID}.vibe.kitchen`, custom_domain: true }]);
  assert.equal(config.main, 'index.js');
  assert.deepEqual(config.d1_databases, [{
    binding: 'DB',
    database_name: 'db-name',
    database_id: 'db-id',
    migrations_dir: 'migrations'
  }]);
  assert.deepEqual(input.secrets, { API_KEY: 'runtime-secret' });
  assert.deepEqual((await parseGzipTarArchive(input.archive)).map((file) => file.path), ['wrangler.jsonc', 'index.js']);
});

test('contract rejection happens before storage or runner provisioning', async () => {
  const files = validFiles();
  files[0].data = bytes(JSON.stringify({
    main: 'index.js',
    compatibility_date: '2026-12-27',
    build: { command: 'echo unsafe' }
  }));
  const { calls, overrides } = fixture({
    loadCommit: async () => {
      calls.push('load');
      return files;
    },
    getStorage: async () => { throw new Error('storage must not be called'); },
    getRunner: () => { throw new Error('runner must not be called'); }
  });
  await assert.rejects(
    () => deployExactCommit(context(), overrides),
    (error) => error instanceof WorkerContractError && error.issues.some((issue) => issue.code === 'CUSTOM_BUILD_NOT_SUPPORTED')
  );
  assert.deepEqual(calls, ['load']);
});

test('public vars cannot collide with runtime secrets or reach provisioning', async () => {
  const files = validFiles();
  const config = JSON.parse(decoder.decode(files[0].data));
  config.vars = { API_KEY: 'public-value' };
  files[0].data = bytes(JSON.stringify(config));
  const { calls, overrides } = fixture({
    loadCommit: async () => {
      calls.push('load');
      return files;
    },
    getSecrets: async () => {
      calls.push('secrets');
      return { API_KEY: 'runtime-secret' };
    },
    getStorage: async () => { throw new Error('storage must not be called'); },
    getRunner: () => { throw new Error('runner must not be called'); }
  });
  await assert.rejects(
    () => deployExactCommit(context(), overrides),
    (error) => error instanceof WorkerContractError && error.issues.some((issue) => issue.code === 'SECRET_VAR_CONFLICT')
  );
  assert.deepEqual(calls, ['load', 'secrets']);
});

test('access configuration failure happens before storage or runner provisioning', async () => {
  const { calls, overrides } = fixture({
    ensureAccess: async () => {
      calls.push('access');
      throw new DeploymentError('Access configuration failed', 502, 'ACCESS_CONFIGURATION_FAILED');
    },
    getStorage: async () => { throw new Error('storage must not be called'); },
    getRunner: () => { throw new Error('runner must not be called'); }
  });
  await assert.rejects(
    () => deployExactCommit(context(), overrides),
    (error) => error instanceof DeploymentError && error.code === 'ACCESS_CONFIGURATION_FAILED'
  );
  assert.deepEqual(calls, ['load', 'secrets', 'access']);
});

test('runner failure and partial failure never record a successful revision', async () => {
  for (const deployed of [false, true]) {
    const { overrides, marked } = fixture({
      getRunner: () => ({
        deploy: async () => ({
          success: false,
          deployed,
          log: 'step failed',
          url: 'https://vibe-app.example.workers.dev'
        })
      }),
      healthCheck: async () => { throw new Error('health must not be called'); },
      markDeployed: async () => { throw new Error('mark must not be called'); }
    });
    const result = await deployExactCommit(context(), overrides);
    assert.equal(result.success, false);
    assert.equal(result.deployed, deployed);
    assert.equal(result.revision, COMMIT);
    assert.equal(result.url, deployed ? `https://vibe-${APP_ID}.vibe.kitchen` : undefined);
    assert.deepEqual(marked, []);
  }
});

test('health failure leaves the partial deployment visible but unrecorded', async () => {
  const { overrides, marked } = fixture({
    healthCheck: async () => ({ ok: false, status: 503 })
  });
  const result = await deployExactCommit(context(), overrides);
  assert.equal(result.success, false);
  assert.equal(result.deployed, true);
  assert.equal(result.healthStatus, 503);
  assert.match(result.log, /smoke check failed with HTTP 503/);
  assert.deepEqual(marked, []);
});

test('metadata races are surfaced after an otherwise successful deployment', async () => {
  const { overrides } = fixture({ markDeployed: async () => false });
  const result = await deployExactCommit(context(), overrides);
  assert.equal(result.success, false);
  assert.equal(result.deployed, true);
  assert.match(result.log, /repository was unlinked or changed/);
});

test('a missing repository fails before downloading source', async () => {
  const { overrides } = fixture({
    getRepository: async () => null,
    loadCommit: async () => { throw new Error('download must not be called'); }
  });
  await assert.rejects(
    () => deployExactCommit(context(), overrides),
    (error) => error instanceof GitSourceError && error.code === 'SYNC_REQUIRED'
  );
});

test('HTTP smoke checks are restricted to Vibe Kitchen App URLs and retry transient failures', async () => {
  await assert.rejects(() => checkDeployedWorker('https://example.com', async () => new Response('no')), /non-Vibe-Kitchen App URL/);
  await assert.rejects(() => checkDeployedWorker('https://vibe-app.example.workers.dev', async () => new Response('no')), /non-Vibe-Kitchen App URL/);
  await assert.rejects(() => checkDeployedWorker('https://vibe.kitchen', async () => new Response('no')), /non-Vibe-Kitchen App URL/);
  let calls = 0;
  let requestedPath;
  let cacheControl;
  const result = await checkDeployedWorker(
    'https://vibe-app.vibe.kitchen',
    async (input, init) => {
      calls += 1;
      requestedPath = new URL(String(input)).pathname;
      cacheControl = new Headers(init?.headers).get('cache-control');
      return new Response(calls === 1 ? 'not yet ready' : 'ok', { status: calls === 1 ? 404 : 200 });
    },
    2,
    0
  );
  assert.deepEqual(result, { ok: true, status: 200 });
  assert.equal(calls, 2);
  assert.equal(requestedPath, '/health');
  assert.equal(cacheControl, 'no-cache');
});
