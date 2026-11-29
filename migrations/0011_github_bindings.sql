-- Prototype binding metadata only. No tokens or file contents are stored.
-- Creation is explicit and never overwrites an existing app binding.
CREATE TABLE IF NOT EXISTS app_github_bindings (
 app_id TEXT PRIMARY KEY REFERENCES apps(id) ON DELETE CASCADE,
 repository TEXT NOT NULL,
 branch TEXT NOT NULL,
 base_commit TEXT NOT NULL,
 base_tree TEXT NOT NULL,
 directory TEXT NOT NULL,
 created_at TEXT NOT NULL,
 updated_at TEXT NOT NULL
);
