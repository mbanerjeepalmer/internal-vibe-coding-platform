-- Controls whether an App may provision or use its OpenCode editor sandbox.
-- Existing Apps keep the current behavior. Disabling this does not destroy a
-- sandbox or delete source; teardown remains a separate, explicit operation.
-- Exact-commit deployment and Git/repository metadata do not depend on it.
ALTER TABLE apps ADD COLUMN sandbox_enabled INTEGER NOT NULL DEFAULT 1
	CHECK (sandbox_enabled IN (0, 1));
