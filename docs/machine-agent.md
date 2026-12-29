# Machine deployment target

Vibe Kitchen has a trusted, App-scoped interface for agents running on a developer's machine. It uses the exact-commit Worker deployment path; it does not expose a sandbox, a laptop shell, or browser session cookies.

> **Pilot status:** deployment requests are synchronous, but every attempt is persisted and has a recoverable lease. This is intended for trusted agents acting as a current Head Chef. It is not yet a multi-tenant, untrusted-code deployment service.

## Security model

- A Head Chef issues a credential from the App's **Machine agent** panel. Credentials are bound to one App, one user, selected scopes, and an expiry of 1–90 days.
- Plaintext tokens have 256 bits of randomness and are shown once. D1 stores only their SHA-256 hashes.
- `deployments:read` permits history/status reads. `deployments:write` permits deploy and rollback and requires current Head-Chef membership on every request.
- Expiry, revocation, App membership, role, scope, and App binding are revalidated on every request. Removing access or demoting the user takes effect immediately.
- Machine routes ignore ambient Better Auth cookies. Browser credential-management routes still require the normal authenticated session and Head Chef role.
- **Write access is production code execution.** Deployed code receives the App's runtime permissions and secrets and can run its D1 migrations. Issue credentials only to trusted agents. `agent_visible=false` does not make a value unavailable to deployed code.

Credential issuance/revocation and their audit events are written atomically. Deployment records never contain plaintext machine tokens, source archives, Cloudflare deploy credentials, or runtime secret values.

## Executive Chef deploys

An Executive Chef can deploy an exact commit from `/executive` without switching to the App member's account. The server requires an audit comment, uses the platform Cloudflare credential and the repository owner's existing GitHub authorization, and records the action in `admin_actions`. This is an instance-admin override, not a change to the normal App-membership checks. It uses the same deployment lease, contract validation, migrations, Access setup, health check, and deployment history as browser/machine deployments.

## Install and store a token

Node.js 24 or newer is required.

```sh
npm install --global ./cli
vk help
```

Create a token in the App UI, copy it, then pipe it from the clipboard or a secure credential vault. Interactive terminal entry is disabled so the token cannot echo into scrollback.

```sh
pbpaste | vk auth set --app "$APP_ID"
# or: vk auth set --app "$APP_ID" < /secure/path/token-file
```

On macOS the CLI uses `security -i` for Keychain writes, so the token travels over stdin rather than argv. `auth clear` reports lock/permission failures instead of falsely claiming removal. A `0600` file store is used on other platforms and for tests.

```sh
vk auth clear --app "$APP_ID"
```

The CLI rejects credential-shaped argv, unknown options, valueless options, and remote plain-HTTP origins. HTTPS is required except for explicit loopback development.

## Deploy, inspect, and roll back

```sh
# Deploy an exact commit already pushed to the linked GitHub repository.
vk deploy --app "$APP_ID" --commit "$COMMIT" --idempotency-key "$COMMIT"

# List recent attempts (summaries without large logs).
vk deployments --app "$APP_ID"

# Read one attempt, including its redacted log.
vk status --app "$APP_ID" --deployment "$DEPLOYMENT_ID"

# Redeploy the Worker SHA from an earlier successful attempt.
vk rollback --app "$APP_ID" --deployment "$DEPLOYMENT_ID" --idempotency-key "rollback-$DEPLOYMENT_ID"

# After inspecting an interrupted Worker, explicitly recover its expired lease.
vk recover --app "$APP_ID" --deployment "$DEPLOYMENT_ID" --confirm inspect-worker
```

Commands emit JSON. API errors produce a nonzero exit. Reusing an Idempotency-Key with the same user, App, operation, and commit returns the original attempt without executing again, even if deploy credentials or repository configuration were subsequently removed. Reusing it for a different operation is rejected. Use a new key for a new deployment.

For local development, `VK_BASE_URL=http://127.0.0.1:4173` is allowed. `VK_CREDENTIAL_STORE=file` and `VK_CONFIG_DIR` select the file store for tests.

## Deployment attempts and serialization

`app_deployments` records the App/Kitchen, user, optional machine credential, repository identity, exact SHA, idempotency key, optional rollback source, status, stage, Worker URL, health result, redacted/capped log, and timestamps.

Statuses are:

- `pending` / `running`: accepted or executing; retrying the same key returns the attempt rather than starting another.
- `succeeded`: deployment, health check, and metadata update completed.
- `failed`: no successful deployment was recorded; read the error and log.
- `partial`: the Worker may have changed, but a later step failed. No rollback is implied.
- `unknown`: the lease was interrupted or lost. Worker side effects are unknown; inspect the App before retrying.

Exact browser/machine deployments, legacy workspace deploy/undeploy, repository link/unlink, and workspace clone/pull/push share a per-App lease. Acquisition is atomic, heartbeats renew it during work, and release is conditional on ownership. Attempt updates are conditional on both expected status and lease ownership, so stale readers/executions cannot overwrite newer metadata.

An expired lease **cannot be taken automatically**. After confirming that the old execution is stopped and inspecting the Worker, a Head Chef must run `vk recover ... --confirm inspect-worker`. Recovery clears only an expired lease and marks an active attempt `unknown`; active leases cannot be cleared. This explicit attestation is required because a lease alone cannot fence an external Worker side effect.

History responses omit logs to keep pagination bounded. Status and deploy responses include the redacted log.

## Rollback boundary

Rollback creates a **new deployment attempt** for the original successful SHA and links it with `rollback_of`. The original repository owner/name/branch must still match. It does not reverse App D1 migrations, data, runtime secrets, or other external side effects. Failed, partial, and unknown attempts cannot be rolled back through this interface.

## Machine API

All routes require `Authorization: Bearer <machine-token>` and an `Idempotency-Key` for POST requests.

| Method and path | Scope | Purpose |
| --- | --- | --- |
| `GET /api/machine/v1/apps/{appId}/deployments` | read | List recent summaries; optional `?limit=1..50` |
| `POST /api/machine/v1/apps/{appId}/deployments` | write | Deploy `{"commit":"<full SHA>"}` |
| `GET /api/machine/v1/apps/{appId}/deployments/{deploymentId}` | read | Read one attempt and its log |
| `POST /api/machine/v1/apps/{appId}/deployments/{deploymentId}/rollback` | write | Redeploy the original successful SHA |
| `POST /api/machine/v1/apps/{appId}/deployments/{deploymentId}/recover` | write | Clear an expired lease after `{"confirm":"inspect-worker"}` |

The existing browser exact-deploy endpoint uses the same attempt service and lock. Machine credentials cannot call sandbox, OpenCode, file, preview, secret-administration, or legacy workspace routes.

## Next increments

- Durable asynchronous execution with reconnectable progress and cancellation;
- exact-commit undeploy with explicit data/secret semantics;
- selected-repository, read-only GitHub App installations and narrower Cloudflare credentials;
- preview/production separation and additional bindings;
- cross-account App routing and capacity beyond the shared zone's regular-Worker custom-domain quota;
- broader history, log export, and operational metrics.

Until those land, use this pilot only with trusted Apps and agents, and inspect any `partial` or `unknown` attempt before retrying.
