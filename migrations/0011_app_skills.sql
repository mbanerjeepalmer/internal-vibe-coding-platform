-- Per-App overrides on top of the Kitchen's default skill selection (see
-- kitchen_skills / migration 0009). A row means the App explicitly opted in or
-- out of a catalog skill: enabled=1 forces it on even when the Kitchen hasn't
-- selected it ("adding"), enabled=0 forces it off even when the Kitchen has
-- ("overriding"). Skills with no row inherit the Kitchen's default. skill_id is
-- a catalog id in src/lib/server/skills.ts, not a foreign key — same rationale
-- as kitchen_skills.
CREATE TABLE IF NOT EXISTS app_skills (
	app_id TEXT NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
	skill_id TEXT NOT NULL,
	enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
	created_at TEXT NOT NULL,
	PRIMARY KEY (app_id, skill_id)
);
