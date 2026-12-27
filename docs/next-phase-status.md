# Next-phase status

Date: 2026-12-27 (updated from the 2026-11-29 baseline below)
Worktree: `/Users/mbp/Projects/internal-vibe-coding-platform`

## Current increment: Worker contract implementation

Branch `feat/implement-worker-contract` implements the portable contract at
`POST /api/kitchen/[projectId]/deploy/commit`: exact-SHA download and validation,
platform-owned config, a serialized fixed-step container runner, D1 migrations,
runtime-secret reconciliation, HTTP smoke checks, and deployed-SHA metadata.
The legacy workspace path remains unchanged for compatibility. The isolated
external-repository vertical slice passed with two exact SHAs, D1 persistence,
secret rotation/deletion, static assets, and log-redaction checks. Production
rollout and the interactive GitHub OAuth flow remain pending. See
`docs/worker-contract.md` for the API and verification requirements.

## Previous increment: Git-backed Apps

Branch `feat/git-repositories` implements the Git source/history foundation:
explicit GitHub OAuth account linking, encrypted token storage, repository
create/link, confirmed clone, clean-or-confirmed pull, expected-head non-forced
push, revision-tagged R2 recovery, clean-commit deploy checks, and an App
sidebar workflow. See `docs/git-repositories.md` for exact semantics, limits,
OAuth setup, and remaining live verification.

Status: PR #12 merged as `754331b` and deployed through green CI. Migration
`0012_git_repositories.sql` is applied in production. The public contract later
shipped through PR #13 as `7553b1d`. Live GitHub OAuth/repository and
OpenCode/Daytona vertical slices remain unverified.

The browser test harness now starts Vite with `SANDBOX_PROVIDER=local`, and
the display-name test waits for hydration, fixing the two audit-time failures.
Non-breaking dependency audit fixes and Vite 8.4.6 are included; the remaining
six low/moderate/high advisories need separately tested major SvelteKit and
Daytona upgrades. No critical advisories remain in the reported audit.

Remaining before claiming Git support production-ready: GitHub OAuth secrets,
live OAuth/repository/deploy verification, protected/revoked-account tests,
Cloudflare bridge replacement implementation, diff/history/PR UX, and narrower
selected-repository credentials.

## Earlier baseline (2026-11-29)

### User decisions applied

- Support **both** Daytona and Cloudflare sandbox providers. Cloudflare first; Pi Durable after Cloudflare is stable.
- GitHub durable source after Cloudflare.
- Deploy naming/routing/preview-prod isolation after Git.
- **Multiplayer is explicitly out of scope for now.** No safe concurrent write/turn/deploy guarantee is claimed.
- Accepted documented risk: app/agent-injected secrets can be read/exfiltrated by code running in the sandbox. **Platform-level secrets must never be exposed to app agents/sandboxes.**

## Completed in this pass

- Added `docs/next-phase-plan.md` (intermediate execution plan) and updated `docs/next-phase-review.md`.
- Completed AGENTS wrapper step 5: App-level skill overrides (migration `0011_app_skills.sql`, control-plane helpers, sandbox resolution, App sidebar UI, Kitchen awake-sandbox resync, Playwright test added).
- Sandbox provider guardrails: explicit `SANDBOX_PROVIDER=daytona|cloudflare|local`; unknown/missing fail clearly; missing fails outside dev; `local` dev-only; `daytona` requires `DAYTONA_API_KEY`; `cloudflare` requires `SANDBOX_WORKSPACE` binding.
- Integrated Cloudflare workspace provider adapter modules from `origin/feat/cloudflare-provider` shape (`cloudflare-provider.ts`, `cloudflare-project.ts`, `cloudflare-transport.ts`) behind `SandboxProvider`. Request-scoped binding; no production binding configured yet. Deploy/undeploy through Cloudflare sandbox provider returns explicit unsupported error.
- OpenCode client/preview proxy support optional sandbox/preview `fetch` transport for binding-backed providers.
- Safety hardening: Wrangler deploy/undeploy refuses `wrangler.jsonc` name mismatch; migration/deploy partial-failure messaging; source export/listing excludes `.env*`/`.dev.vars*` defense-in-depth.
- Docs: `docs/secrets-and-access.md` (current model, known limits, audit checklist).
- Tests: `tests/unit/sandbox-provider-config.test.mjs`, `tests/unit/cloudflare-provider.test.mjs`.

## Verification

- `node --experimental-strip-types --test tests/unit/sandbox-provider-config.test.mjs tests/unit/cloudflare-provider.test.mjs` - pass (11/11)
- `npm run check` - pass (0 errors, 13 pre-existing warnings)
- `npm run build` - pass
- Playwright e2e not run in this environment.

## Remaining / blocked

### Cloudflare sandbox (next)
- Provision real Cloudflare sandbox/workspace infrastructure (binding, DO/container/runtime implementation, networking, image/runtime with OpenCode/Node/tooling, persistence model). Current code expects `SANDBOX_WORKSPACE` binding implementing the `CloudflareWorkspaceBridge` RPC.
- Live-verify: fresh provision, restore-from-R2, resume, concurrent provisioning, idle/shutdown, preview, file ops, deploy behavior, failure reporting.
- Daytona remains available via `SANDBOX_PROVIDER=daytona`.

### Platform-level secret boundary (needs focused audit)
- Platform/control-plane secrets (`BETTER_AUTH_SECRET`, `RESEND_*`, `SECRET_ENCRYPTION_KEY`, platform Cloudflare creds, etc.) must never reach app sandboxes/prompts/logs/SSE/snapshots/browser. Current implementation injects only app-resolved secrets into sandbox env, but a full audit and tests are still required before claiming complete.
- App-injected secret exfiltration by sandbox code is accepted/documented risk; platform secrets are not.

### After Cloudflare stable
- **Pi Durable spike**: configurable agent option; tools, streaming, model creds, cancellation, session/workspace recovery; keep OpenCode working until parity.
- **GitHub follow-up**: live verification plus diff/history/PR/conflict UX. The core clone/pull/push/recovery increment is described above; R2 remains source-only recovery, not a Git backup.
- **Deploy/naming/routing**: slug/routing spike (`apps.vibe.kitchen`), preview/prod isolation, server-side target ownership validation, migration partial-failure recovery/UI.
- **Multiplayer**: out of scope for now.

## Environment notes

- `.dev.vars` exists locally and contains key names for Better Auth/Resend/Daytona/Cloudflare/secret encryption (values redacted here). Production Worker secrets must be checked with `npx wrangler secret list`; before deploying current guardrails, ensure `SANDBOX_PROVIDER` is explicitly set in production.
- `wrangler` CLI is available through project deps via `npx wrangler`.
