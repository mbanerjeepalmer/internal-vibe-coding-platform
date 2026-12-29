import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFile } from 'node:fs/promises';

test('executive deploy migration preserves audit history and accepts deploy actions', async () => {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(`
    CREATE TABLE "user" (id TEXT PRIMARY KEY);
    CREATE TABLE kitchens (id TEXT PRIMARY KEY);
    CREATE TABLE apps (id TEXT PRIMARY KEY);
    CREATE TABLE admin_actions (
      id TEXT PRIMARY KEY,
      actor_id TEXT NOT NULL REFERENCES "user"(id),
      kitchen_id TEXT REFERENCES kitchens(id) ON DELETE SET NULL,
      app_id TEXT REFERENCES apps(id) ON DELETE SET NULL,
      kind TEXT NOT NULL CHECK (kind IN ('sql', 'bash')),
      command TEXT NOT NULL,
      comment TEXT,
      forced INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL CHECK (status IN ('ok', 'error')),
      result TEXT,
      created_at TEXT NOT NULL
    );
    INSERT INTO "user" VALUES ('admin-1');
    INSERT INTO admin_actions VALUES
      ('action-1', 'admin-1', NULL, NULL, 'sql', 'SELECT 1', 'test', 0, 'ok', NULL, '2026-01-01');
  `);
  const migration = await readFile(new URL('../../migrations/0018_admin_action_deploy.sql', import.meta.url), 'utf8');
  sqlite.exec(migration);
  sqlite.exec("INSERT INTO admin_actions VALUES ('action-2', 'admin-1', NULL, NULL, 'deploy', 'Deploy abc', 'ship', 0, 'ok', NULL, '2026-01-02')");
  const rows = sqlite.prepare('SELECT id, kind FROM admin_actions ORDER BY id').all().map((row) => ({ ...row }));
  assert.deepEqual(rows, [
    { id: 'action-1', kind: 'sql' },
    { id: 'action-2', kind: 'deploy' }
  ]);
});
