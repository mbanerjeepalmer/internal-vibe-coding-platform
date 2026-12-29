-- Allow the Executive Chef console to audit exact-commit App deployments.
CREATE TABLE admin_actions_new (
	id TEXT PRIMARY KEY,
	actor_id TEXT NOT NULL REFERENCES "user"(id),
	kitchen_id TEXT REFERENCES kitchens(id) ON DELETE SET NULL,
	app_id TEXT REFERENCES apps(id) ON DELETE SET NULL,
	kind TEXT NOT NULL CHECK (kind IN ('sql', 'bash', 'deploy')),
	command TEXT NOT NULL,
	comment TEXT,
	forced INTEGER NOT NULL DEFAULT 0,
	status TEXT NOT NULL CHECK (status IN ('ok', 'error')),
	result TEXT,
	created_at TEXT NOT NULL
);

INSERT INTO admin_actions_new
	(id, actor_id, kitchen_id, app_id, kind, command, comment, forced, status, result, created_at)
SELECT
	id, actor_id, kitchen_id, app_id, kind, command, comment, forced, status, result, created_at
FROM admin_actions;

DROP TABLE admin_actions;
ALTER TABLE admin_actions_new RENAME TO admin_actions;
CREATE INDEX admin_actions_created_idx ON admin_actions(created_at DESC);
