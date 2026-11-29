# Next phase review

Date: 2026-11-29  
Branch/worktree: `/Users/mbp/Projects/internal-vibe-coding-platform` (`main`)

## Scope reviewed

- `AGENTS.md` (wrapper implementation order, runbook, guardrails)
- `docs/02_real_spec.md`
- `docs/03_opencode_backend_spec.md`
- `docs/next-phase-spec.md` (present on `origin/docs/kitchen-next-phase`; not currently in `main`)
- Current control-plane, sandbox, app routes, migrations, and tests

## Current state summary

### Landed / in place

- **Wrapper steps 1-4 (AGENTS.md)** are implemented in the codebase as described: authenticated org/Kitchen/App control plane and invitation flow, server-authorised App routing through OpenCode workspace, R2 source snapshots (`APP_SOURCE`, `app-source.ts`, sandbox export/restore hooks), and Kitchen/App secret UI with encrypted storage and runtime/process injection semantics.
- **Kitchen default skills (AGENTS.md step 5, first half)** are landed: Head Chef selects built-in skills from `src/lib/server/skills.ts`, stored in `kitchen_skills` (migration 0009), materialised into app sandboxes as `.opencode/skills/kitchen-<id>/SKILL.md`, resynced through `ensureProjectScaffold`/sandbox guidance sync.
- **App-level skill overrides (AGENTS.md step 5, completed this pass)** are now landed:
  - `migrations/0011_app_skills.sql` adds per-app overrides (`enabled=1` force on, `enabled=0` force off, no row inherits Kitchen default).
  - `src/lib/server/control-plane.ts` adds `getAppSkillOverrides`, `getEffectiveAppSkillIds`, `setAppSkillOverride`.
  - `src/lib/server/sandbox-context.ts` resolves effective skills for sandbox provisioning/sync.
  - App sidebar UI (`src/routes/apps/[appId]/+page.svelte`, `+page.server.ts`) exposes per-skill Inherit/On/Off controls; save action attempts best-effort resync when sandbox is awake.
  - Playwright coverage added: `tests/quality-of-life.spec.ts` “an app can override a Kitchen skill and the override persists”.

### Verification run this pass

- `npm run check`: pass, 0 errors, 13 pre-existing warnings.
- `npm run build`: pass.
- Playwright e2e not executed in this environment.

## Gaps against `docs/next-phase-spec.md`

The next-phase spec is a broad draft; many items require spikes, product decisions, credentials, or live Cloudflare/GitHub/Daytona infrastructure. Status below is a pragmatic codebase review, not a claim of production readiness.

### Phase 1: unblock development

- **Cloudflare sandbox backend not added.** `SandboxProvider` currently has Daytona and local-process implementations; selection depends on `DAYTONA_API_KEY`. No explicitly configured Cloudflare sandbox provider.
- **Silent local fallback risk.** When `DAYTONA_API_KEY` is absent, `getSandboxProvider()` falls back to `LocalProcessSandboxProvider`. Spec requires failing clearly when chosen provider unavailable/misconfigured and no silent local-process fallback in production.
- **Provider/agent coupling remains.** `sandbox.ts` still embeds OpenCode startup, model config, Wrangler deploy/undeploy assumptions, and project scaffold concerns behind one provider interface; only minimal separation exists.
- **Daytona failure diagnosis/reporting incomplete.** Need targeted investigation and actionable error surfacing; do not assume cause.
- **End-to-end Cloudflare workflow proof not recorded here.** Fresh/resumed, concurrent provisioning, idle shutdown, failure reporting, and small persistent app deploy/reopen need live verification.

### Agent direction

- **OpenCode only.** No Pi Durable-based agent option/configurable choice implemented. No spike evidence for coding tools, streaming, model credentials, cancellation, session history/recovery, or durable runtime/storage placement.
- **Conversation/workspace state separation not fully specified/tested.** Interrupt-during-shell/deploy side-effect behavior needs explicit exercise.

### GitHub, branches and self-hosted development

- **Not implemented.** No GitHub account/installation connection, repo import/branch selection, commit/push/PR flow, or conflict/revoked-access handling.
- **R2 snapshots are not Git backups.** Snapshots exclude `.git` and Git metadata by design; restoring snapshot is not equivalent to restoring repo/branch/uncommitted Git state. Spec requires explicit definition/testing of restore semantics, including uncommitted work, without restoring credentials or losing history.
- **No Vibe-Kitchen-on-Vibe-Kitchen proof path.** Separate branch/isolated preview env, own D1/R2/secrets, test suite, deployment path, and production-data isolation not demonstrated.

### Secrets and permissions

- **Audit needed before declaring secure.** Encryption/key storage, role checks, secret injection, logging, rotation, and redaction need code review and live tests.
- **Secret boundary limitations remain.** Agent shell access can read env vars/exfiltrate; masking/prompting are not security boundaries. Spec calls for narrowly scoped/short-lived credentials or platform-mediated actions where possible.
- **Preview/prod separation not complete.** Dev/preview/production credentials and databases need explicit separation; deploy/undeploy authority should validate target ownership outside project workspace and avoid running arbitrary repo code with account-wide deployment credentials.

### Deployment and naming

- **No stable readable slug/routing design implemented.** Current deploy path relies on Wrangler/workers.dev URL extraction and worker naming conventions. Wildcard DNS/routing/TLS/account-limit/tenant-isolation spike required before committing to URL design.
- **Migration failure/partial-state reporting limited.** Spec requires clear reporting/recovery path when migration succeeds and deploy fails; no automatic rollback claim.

### Multiplayer and local connection

- **Shared conversation exists, but concurrent write coordination is unspecified/incomplete.** Needs single-writer or clear coordination for concurrent edits/agent turns/deploys; conflict surfacing; simultaneous-session/reconnection tests.
- **Local connector not implemented.** Future capability; requires supported integration interfaces and consent model.

## Recommended next actions (priority)

1. **Cloudflare sandbox provider (in progress):** add `SANDBOX_PROVIDER=cloudflare` config/factory support and port isolated provider modules behind explicit config; keep Daytona/local working. Live verification blocked until Cloudflare sandbox bindings/runtime are provisioned.
2. **Platform-level secret boundary:** enforce that platform/control-plane secrets never enter app sandbox env, prompts, logs, SSE, snapshots, or browser payloads; add tests.
3. **GitHub durable source (after Cloudflare stable):** GitHub connect/import/branch/commit/push/PR; define restore semantics including uncommitted work; R2 snapshots are source-only fallback, not Git history.
4. **Deploy/naming/routing (after Git):** stable slugs/routing spike, preview/prod isolation, server-side target ownership validation, migration partial-failure recovery.
5. **Multiplayer:** explicitly out of scope for now; no safe concurrent write guarantee.

See `docs/next-phase-plan.md` for the execution plan and decision log.
