-- Non-secret identifiers for the platform-wide Better Auth OIDC provider.
-- OAuth client secrets remain hashed by Better Auth; Cloudflare receives the
-- raw secret only during setup and it is never returned to the browser or logged.
CREATE TABLE platform_oidc_config (
	id INTEGER PRIMARY KEY CHECK (id = 1),
	client_id TEXT NOT NULL,
	identity_provider_id TEXT NOT NULL,
	callback_url TEXT NOT NULL,
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL
);
