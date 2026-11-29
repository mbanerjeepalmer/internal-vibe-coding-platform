# Next-phase implementation plan

Date: 2026-11-29  
Status: intermediate plan; execute in order, land safe increments, keep existing Daytona/OpenCode paths working.

## Decisions (confirmed by user)

- **Sandbox providers**: support both Daytona and Cloudflare. Cloudflare provider integration first; Pi Durable agent spike after Cloudflare sandbox is stable.
- **Git**: GitHub/repo/branch/PR flow after Cloudflare sandbox work.
- **Deploy**: deploy naming/routing/preview-prod isolation after Git.
- **Multiplayer**: explicitly out of scope for now; document limitation and avoid risky concurrent-write claims.
- **Secrets risk**: accepted for app/agent-injected secrets as documented risk (agent shell can read/exfiltrate env vars). **Platform-level secrets must not be exposed to app agents/sandboxes.**

## Current baseline (already landed)

- AGENTS wrapper steps 1-4 landed; step 5 Kitchen defaults + App-level overrides landed on this branch.
- `SANDBOX_PROVIDER=daytona|local` explicit selection guardrails landed; no silent production local fallback.
- Deploy refuses `wrangler.jsonc` name mismatch for expected `vibe-<appId>`; migration/deploy partial-failure messaging improved.
- R2 source snapshots exist; sensitive env files excluded from export/listing defense-in-depth.
- Review/audit docs: `docs/next-phase-review.md`, `docs/secrets-and-access.md`.

## Workstreams

### A. Cloudflare sandbox provider (now)

**Goal:** make Cloudflare a first-class, explicitly configured sandbox provider alongside Daytona, without regressing Daytona/local.

1. **Config/factory**
   - Extend provider config to accept `SANDBOX_PROVIDER=cloudflare|daytona|local`.
   - Production: no implicit default; unknown/missing fails clearly.
   - Cloudflare requires required Cloudflare sandbox binding/config; fail clearly when missing/misconfigured.
   - Local remains dev-only.
2. **Provider integration**
   - Port/adapt `origin/feat/cloudflare-provider` workspace/provider/transport/project modules behind the existing `SandboxProvider` interface where compatible.
   - Keep implementation isolated and request-scoped; do not add production bindings unless explicitly configured.
   - Ensure authz remains server-side (`requireAppAccess`/`requireActiveAppSession`) before any sandbox operation.
3. **Parity/safety gaps**
   - Verify restore-before-start, path validation, no credentials to deploy/undeploy through sandbox provider, provisioning serialization, and cleanup semantics.
   - Document unsupported operations (deploy/undeploy through Cloudflare workspace provider if not implemented) with actionable errors.
4. **Verification**
   - Unit tests for provider config/factory and path/restore/deploy guard behavior.
   - `npm run check`, `npm run build`.
   - Live Cloudflare sandbox verification is blocked until Cloudflare sandbox infra/bindings/credentials are available; record exact steps.

### B. Platform-level secret protection (now)

**Goal:** app agents must never receive platform-level secrets.

1. **Classify secrets**
   - Platform-level: `BETTER_AUTH_SECRET`, `RESEND_API_KEY`, `RESEND_FROM_EMAIL`, `SECRET_ENCRYPTION_KEY`, platform `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID` Worker secrets, and any equivalent control-plane credentials. These are never injected into app sandboxes, prompts, logs, snapshots, or browser payloads.
   - App/Kitchen secrets: only `agentVisible=true` secrets may be injected into app sandbox env; deploy-only (`agentVisible=false`) may be read server-side for platform operations only.
2. **Enforcement**
   - Audit sandbox env construction, deploy/undeploy command env, prompt/session/file APIs, logs, SSE, and snapshots/exports for secret leakage.
   - Add allow/deny guardrails so platform env vars are not forwarded by default; only explicit app-secret env passes through.
   - Ensure R2 snapshots and file listings continue excluding sensitive env files.
3. **Tests/docs**
   - Unit tests for secret filtering/classification and redaction where possible.
   - Update `docs/secrets-and-access.md` with platform-secret boundary.

### C. GitHub durable source (after Cloudflare sandbox stable)

**Goal:** real Git-backed source/history, not R2-only snapshots.

- Connect GitHub installation/OAuth; import/select repo+branch.
- Per-app durable branch/workflow; commit/push/pull/PR/conflict handling.
- Define restore semantics for uncommitted work, credentials, and history.
- Keep R2 snapshots as fallback/cache only if explicitly decided.
- Vibe-Kitchen-on-Vibe-Kitchen proof path: isolated preview env, own D1/R2/secrets, test/deploy flow.

**Blocked until:** Cloudflare sandbox stable + GitHub app credentials/model chosen. When ready, provide GitHub App/OAuth setup: app name, callback URL(s), webhook config if needed, repository permissions (contents, metadata, pull requests, issues as needed), installation target, and test repo.

### D. Deploy/naming/routing (after Git)

- Stable readable slugs/routing spike (`apps.vibe.kitchen` wildcard DNS/TLS/account limits/tenant isolation).
- Preview vs prod separation, separate non-prod credentials/resources.
- Validate deploy target ownership server-side outside project-controlled config.
- Improve migration/deploy partial-failure recovery and UI.

### E. Multiplayer (explicitly out of scope now)

- Shared conversation remains; concurrent edit/turn/deploy coordination is not guaranteed.
- Do not claim safe concurrent writes. Future work: single-writer/lock or conflict surfacing + simultaneous-session/reconnection tests.

## Immediate execution in this pass

1. Land this plan and update review/status docs.
2. Add Cloudflare provider config/factory support and isolated provider modules/tests (no production binding required by default).
3. Harden platform-secret boundaries and add tests.
4. Run `npm run check`, `npm run build`, unit tests.
5. Report exactly what remains blocked on external Cloudflare/GitHub/live verification.
