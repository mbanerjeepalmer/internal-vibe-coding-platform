PRAGMA foreign_keys = ON;

-- App-scoped credentials for non-interactive agents. Only a SHA-256 hash of
-- each high-entropy token is stored; plaintext tokens are shown once at
-- issuance and never persisted. scopes is a JSON array validated in code.
CREATE TABLE machine_credentials (
	id TEXT PRIMARY KEY,
	app_id TEXT NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
	user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
	name TEXT NOT NULL,
	token_hash TEXT NOT NULL UNIQUE,
	scopes TEXT NOT NULL,
	created_at TEXT NOT NULL,
	expires_at TEXT NOT NULL,
	revoked_at TEXT,
	last_used_at TEXT
);

CREATE INDEX machine_credentials_app_idx
ON machine_credentials(app_id, created_at DESC);

-- Immutable deployment attempts shared by browser and machine exact-deploy
-- routes. Logs are redacted and capped by the service. No source archives,
-- tokens, deploy credentials, or runtime secret values are stored here.
CREATE TABLE app_deployments (
	id TEXT PRIMARY KEY,
	app_id TEXT NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
	kitchen_id TEXT NOT NULL REFERENCES kitchens(id) ON DELETE CASCADE,
	user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
	machine_credential_id TEXT REFERENCES machine_credentials(id) ON DELETE SET NULL,
	repository_owner TEXT NOT NULL,
	repository_name TEXT NOT NULL,
	repository_branch TEXT NOT NULL,
	commit_sha TEXT NOT NULL,
	idempotency_key TEXT NOT NULL,
	rollback_of TEXT REFERENCES app_deployments(id) ON DELETE SET NULL,
	status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'succeeded', 'failed', 'partial', 'unknown')),
	stage TEXT NOT NULL,
	worker_url TEXT,
	health_status INTEGER,
	log TEXT NOT NULL DEFAULT '',
	error_code TEXT,
	error_message TEXT,
	error_status INTEGER,
	details TEXT,
	created_at TEXT NOT NULL,
	started_at TEXT,
	finished_at TEXT,
	UNIQUE (app_id, idempotency_key)
);

-- Exact and legacy deployments share a recoverable per-App lease. Expiry
-- detects interrupted attempts; explicit operator recovery is required before
-- new work. Stale attempts become `unknown` because side effects are unsafe
-- to infer. Conditional status+lease writes fence stale metadata updates.
CREATE TABLE app_deployment_locks (
	app_id TEXT PRIMARY KEY REFERENCES apps(id) ON DELETE CASCADE,
	deployment_id TEXT NOT NULL UNIQUE,
	lease_expires_at TEXT NOT NULL
);

CREATE INDEX app_deployments_history_idx
ON app_deployments(app_id, created_at DESC);
