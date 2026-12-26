import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildDeploymentConfig } from '../../src/lib/server/deployment-config.ts';
import { isExcludedSourcePath } from '../../src/lib/server/git/model.ts';

test('deploy config is platform-owned while preserving application build settings', () => {
  const source = `{
    // Repository-local settings are not deployment authority.
    "name": "some-other-worker",
    "account_id": "some-other-account",
    "main": "src/worker.js",
    "workers_dev": false,
    "routes": [{ "pattern": "example.com/*", "custom_domain": true }],
    "triggers": { "crons": ["* * * * *"] },
    "d1_databases": [{ "binding": "DB", "database_id": "someone-elses-db" }],
    "r2_buckets": [{ "binding": "OTHER", "bucket_name": "other-bucket" }],
    "dispatch_namespaces": [{ "binding": "OTHER", "namespace": "other-namespace" }],
    "ai_search": { "binding": "OTHER" },
    "access": { "required": true },
    "assets": { "directory": "./public", "binding": "ASSETS" },
    "compatibility_flags": ["nodejs_compat"],
    "vars": { "PUBLIC_MODE": "test" },
  }`;
  const config = JSON.parse(buildDeploymentConfig(source, 'vibe-app-123', {
    databaseId: 'app-db-id',
    databaseName: 'vibe-app-123'
  }));
  assert.equal(config.name, 'vibe-app-123');
  assert.equal(config.workers_dev, true);
  assert.equal(config.main, 'src/worker.js');
  assert.deepEqual(config.assets, { directory: './public', binding: 'ASSETS' });
  assert.deepEqual(config.compatibility_flags, ['nodejs_compat']);
  assert.deepEqual(config.vars, { PUBLIC_MODE: 'test' });
  assert.equal(config.account_id, undefined);
  assert.equal(config.routes, undefined);
  assert.equal(config.triggers, undefined);
  assert.equal(config.r2_buckets, undefined);
  assert.equal(config.dispatch_namespaces, undefined);
  assert.equal(config.ai_search, undefined);
  assert.equal(config.access, undefined);
  assert.deepEqual(config.d1_databases, [{
    binding: 'DB',
    database_name: 'vibe-app-123',
    database_id: 'app-db-id',
    migrations_dir: 'migrations'
  }]);
});

test('undeploy config cannot retain a repository-selected D1 target', () => {
  const config = JSON.parse(buildDeploymentConfig('{"name":"other","d1_databases":[{"database_id":"other"}]}', 'vibe-app-123'));
  assert.equal(config.name, 'vibe-app-123');
  assert.equal(config.d1_databases, undefined);
});

test('invalid source config and generated deploy files are handled safely', () => {
  assert.throws(() => buildDeploymentConfig('{not valid jsonc', 'vibe-app-123'), /invalid/);
  assert.equal(isExcludedSourcePath('.wrangler.vibe.jsonc'), true);
  assert.equal(isExcludedSourcePath('nested/.wrangler.vibe.jsonc'), true);
  assert.equal(isExcludedSourcePath('src/worker.js'), false);
});
