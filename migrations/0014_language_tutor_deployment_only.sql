-- User-requested operations change: run Language tutor as a deployment-only
-- App. This changes only the feature switch; it does not destroy a sandbox,
-- source, a Git branch, or the deployed Worker. The guard makes the operation
-- idempotent if the App was already disabled.
UPDATE apps
SET sandbox_enabled = 0,
	updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE id = '60ef99d8-c07d-4d6c-8c86-2460f12141a0'
	AND sandbox_enabled = 1;
