import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { ensureAppAccessApplication } from '../../src/lib/server/app-access-policy.ts';
import { DeploymentError } from '../../src/lib/server/deployment-errors.ts';

const creds = { CLOUDFLARE_API_TOKEN: 'test-token', CLOUDFLARE_ACCOUNT_ID: 'test-account' };

function database() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(`
    CREATE TABLE "user" (id TEXT PRIMARY KEY, email TEXT NOT NULL);
    CREATE TABLE kitchens (id TEXT PRIMARY KEY, organisation_id TEXT NOT NULL);
    CREATE TABLE organisation_memberships (organisation_id TEXT NOT NULL, user_id TEXT NOT NULL, role TEXT NOT NULL);
    CREATE TABLE kitchen_memberships (kitchen_id TEXT NOT NULL, user_id TEXT NOT NULL, role TEXT NOT NULL);
    CREATE TABLE platform_admins (user_id TEXT PRIMARY KEY, granted_by TEXT, created_at TEXT NOT NULL);
    CREATE TABLE apps (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      kitchen_id TEXT NOT NULL,
      cf_worker_id TEXT,
      cf_access_app_id TEXT,
      subdomain TEXT
    );
    CREATE TABLE app_access_rules (
      id TEXT PRIMARY KEY,
      app_id TEXT NOT NULL,
      rule_type TEXT NOT NULL,
      value TEXT NOT NULL,
      created_by TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE platform_oidc_config (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      client_id TEXT NOT NULL,
      identity_provider_id TEXT NOT NULL,
      callback_url TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    INSERT INTO "user" VALUES ('owner', 'Owner@Example.com'), ('member', 'member@example.com'), ('admin', 'admin@example.com');
    INSERT INTO platform_admins VALUES ('admin', 'admin', '2026-01-01');
    INSERT INTO kitchens VALUES ('kitchen-1', 'org-1');
    INSERT INTO organisation_memberships VALUES ('org-1', 'owner', 'owner');
    INSERT INTO kitchen_memberships VALUES ('kitchen-1', 'member', 'chef');
    INSERT INTO apps VALUES ('app-1', 'Demo', 'kitchen-1', 'worker-tag', NULL, NULL);
    INSERT INTO platform_oidc_config VALUES
      (1, 'client-1', 'idp-better-auth', 'https://team.cloudflareaccess.com/cdn-cgi/access/callback', '2026-01-01', '2026-01-01');
    INSERT INTO app_access_rules VALUES
      ('rule-1', 'app-1', 'domain', 'example.com', 'owner', '2026-01-01'),
      ('rule-2', 'app-1', 'email', 'member@example.com', 'owner', '2026-01-02');
  `);
  const d1 = {
    prepare(sql) {
      let values = [];
      return {
        bind(...bound) {
          values = bound;
          return this;
        },
        async run() {
          return { meta: { changes: Number(sqlite.prepare(sql).run(...values).changes) } };
        },
        async first() {
          return sqlite.prepare(sql).get(...values) ?? null;
        },
        async all() {
          return { results: sqlite.prepare(sql).all(...values) };
        }
      };
    }
  };
  return { sqlite, d1 };
}

function jsonResponse(result, status = 200) {
  return new Response(JSON.stringify({
    success: status < 400,
    result: status < 400 ? result : undefined,
    errors: status < 400 ? [] : [{ message: 'sensitive-upstream-detail' }]
  }), { status, headers: { 'content-type': 'application/json' } });
}

test('automatic Access policy includes Kitchen members, owners, Executive Chefs, and custom rules', async () => {
  const { sqlite, d1 } = database();
  const calls = [];
  let current = null;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const method = init.method ?? 'GET';
    calls.push({ method, body: init.body ? JSON.parse(init.body) : null });
    if (method === 'POST') {
      current = { ...JSON.parse(init.body), id: 'access-1' };
      return jsonResponse({ id: 'access-1' });
    }
    if (method === 'PUT') {
      current = JSON.parse(init.body);
      return jsonResponse({});
    }
    return jsonResponse(current);
  };

  try {
    assert.equal(await ensureAppAccessApplication(d1, 'app-1', creds), 'access-1');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, 'POST');
    const created = calls[0].body;
    assert.equal(created.domain, 'vibe-app-1.vibe.kitchen');
    assert.deepEqual(created.allowed_idps, ['idp-better-auth']);
    assert.deepEqual(created.destinations.map((destination) => destination.type), ['public', 'worker']);
    assert.equal(created.destinations[1].worker_id, 'worker-tag');
    assert.equal(created.policies[0].decision, 'allow');
    assert.deepEqual(created.policies[0].include, [
      { email: { email: 'admin@example.com' } },
      { email: { email: 'member@example.com' } },
      { email: { email: 'owner@example.com' } },
      { email_domain: { domain: 'example.com' } }
    ]);
    assert.equal(sqlite.prepare('SELECT cf_access_app_id FROM apps WHERE id = ?').get('app-1').cf_access_app_id, 'access-1');

    sqlite.prepare('DELETE FROM kitchen_memberships WHERE kitchen_id = ? AND user_id = ?').run('kitchen-1', 'member');
    sqlite.prepare('DELETE FROM app_access_rules WHERE id = ?').run('rule-2');
    assert.equal(await ensureAppAccessApplication(d1, 'app-1', creds), 'access-1');
    assert.equal(calls.length, 3);
    assert.equal(calls[1].method, 'GET');
    assert.equal(calls[2].method, 'PUT');
    const updated = calls[2].body;
    assert.deepEqual(updated.policies[0].include, [
      { email: { email: 'admin@example.com' } },
      { email: { email: 'owner@example.com' } },
      { email_domain: { domain: 'example.com' } }
    ]);
    assert.deepEqual(updated.allowed_idps, ['idp-better-auth']);
    assert.equal(updated.destinations.length, 2);
    assert.equal(updated.destinations[0].uri, 'vibe-app-1.vibe.kitchen');
    assert.equal(updated.destinations[1].worker_id, 'worker-tag');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('deployments fail closed when Better Auth OIDC is not configured', async () => {
  const { d1, sqlite } = database();
  sqlite.prepare('DELETE FROM platform_oidc_config WHERE id = 1').run();
  const originalFetch = globalThis.fetch;
  let called = false;
  globalThis.fetch = async () => { called = true; throw new Error('must not be called'); };
  try {
    await assert.rejects(
      () => ensureAppAccessApplication(d1, 'app-1', creds),
      (error) => error instanceof DeploymentError && error.code === 'OIDC_NOT_CONFIGURED'
    );
    assert.equal(called, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Access setup failures are safe, structured, and do not store an Application id', async () => {
  const { sqlite, d1 } = database();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => jsonResponse(undefined, 403);
  try {
    await assert.rejects(
      () => ensureAppAccessApplication(d1, 'app-1', creds),
      (error) => {
        assert.ok(error instanceof DeploymentError);
        assert.equal(error.code, 'ACCESS_CONFIGURATION_FAILED');
        assert.equal(error.status, 502);
        assert.equal(error.message.includes('sensitive-upstream-detail'), false);
        return true;
      }
    );
    assert.equal(sqlite.prepare('SELECT cf_access_app_id FROM apps WHERE id = ?').get('app-1').cf_access_app_id, null);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
