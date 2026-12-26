PRAGMA foreign_keys = ON;

-- Metadata only. GitHub OAuth tokens stay in Better Auth's account table,
-- encrypted by account.encryptOAuthTokens; they are never copied here or into
-- an App sandbox. The account cascade removes cached profile metadata when a
-- user disconnects GitHub, while App repository coordinates remain intact and
-- require a fresh authorised connection before any subsequent operation.
CREATE TABLE IF NOT EXISTS git_connections (
	user_id TEXT PRIMARY KEY REFERENCES "user"(id) ON DELETE CASCADE,
	account_id TEXT NOT NULL UNIQUE REFERENCES account(id) ON DELETE CASCADE,
	provider TEXT NOT NULL DEFAULT 'github' CHECK (provider = 'github'),
	username TEXT NOT NULL,
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL
);

-- One App can track one repository branch. base_commit is the commit last
-- cloned/pulled/pushed into the editable workspace; remote_commit is the last
-- observed branch head; deployed_commit is recorded only after a successful
-- deploy of that exact commit. NULL base_commit means the repo is linked but
-- has not yet been cloned into the workspace.
CREATE TABLE IF NOT EXISTS app_repositories (
	app_id TEXT PRIMARY KEY REFERENCES apps(id) ON DELETE CASCADE,
	owner TEXT NOT NULL,
	name TEXT NOT NULL,
	branch TEXT NOT NULL,
	base_commit TEXT,
	remote_commit TEXT,
	deployed_commit TEXT,
	linked_by TEXT NOT NULL REFERENCES "user"(id),
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL
);

-- GitHub owner/repository names are case-insensitive; branch names are not.
CREATE UNIQUE INDEX IF NOT EXISTS app_repositories_unique_branch
ON app_repositories(lower(owner), lower(name), branch);

CREATE INDEX IF NOT EXISTS app_repositories_linked_by
ON app_repositories(linked_by, updated_at DESC);
