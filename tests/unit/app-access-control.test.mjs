import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { getAppAccess } from '../../src/lib/server/app-access-control.ts';

function database() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(`
    CREATE TABLE kitchens (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      organisation_id TEXT NOT NULL,
      agent_guidance TEXT,
      default_model_id TEXT,
      default_model_provider_id TEXT
    );
    CREATE TABLE apps (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      kitchen_id TEXT NOT NULL,
      git_branch TEXT NOT NULL,
      current_revision TEXT,
      sandbox_id TEXT,
      sandbox_state TEXT NOT NULL,
      sandbox_enabled INTEGER NOT NULL,
      opencode_session_id TEXT,
      source_saved_at TEXT,
      cf_worker_id TEXT,
      subdomain TEXT
    );
    CREATE TABLE kitchen_memberships (kitchen_id TEXT NOT NULL, user_id TEXT NOT NULL, role TEXT NOT NULL);
    CREATE TABLE organisation_memberships (organisation_id TEXT NOT NULL, user_id TEXT NOT NULL, role TEXT NOT NULL);
    CREATE TABLE platform_admins (user_id TEXT PRIMARY KEY);
    INSERT INTO kitchens VALUES ('kitchen-1', 'Kitchen', 'org-1', '', NULL, NULL);
    INSERT INTO apps VALUES (
      'app-1', 'Language tutor', 'kitchen-1', 'apps/language', NULL, NULL, 'ready', 1, NULL, NULL, NULL, NULL
    );
    INSERT INTO platform_admins VALUES ('admin-1');
    INSERT INTO kitchen_memberships VALUES ('kitchen-1', 'member-1', 'chef');
    INSERT INTO organisation_memberships VALUES ('org-1', 'owner-1', 'owner');
  `);
  const d1 = {
    prepare(sql) {
      let values = [];
      return {
        bind(...bound) {
          values = bound;
          return this;
        },
        async first() {
          return sqlite.prepare(sql).get(...values) ?? null;
        }
      };
    }
  };
  return d1;
}

test('Executive Chefs receive dashboard App access with the head_chef role', async () => {
  const access = await getAppAccess(database(), 'admin-1', 'app-1');
  assert.equal(access?.id, 'app-1');
  assert.equal(access?.role, 'head_chef');
  assert.equal(access?.sandboxEnabled, true);
});

test('Kitchen members, organisation owners, and unrelated users keep their existing access semantics', async () => {
  const db = database();
  assert.equal((await getAppAccess(db, 'member-1', 'app-1'))?.role, 'chef');
  assert.equal((await getAppAccess(db, 'owner-1', 'app-1'))?.role, 'head_chef');
  assert.equal(await getAppAccess(db, 'stranger-1', 'app-1'), null);
});
