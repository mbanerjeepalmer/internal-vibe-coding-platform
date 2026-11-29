# Secrets and access model (current implementation)

This document describes the current Vibe Kitchen behavior as implemented in this repo. It is **not** a claim that the system is fully hardened; it is the baseline for the next-phase spec's secrets/permissions audit.

## Roles and authority

- **Authentication** is required for app/kitchen routes. Server routes resolve the Better Auth session and then authorise via control-plane records.
- **App access** is enforced on the server by `requireAppAccess` / `requireActiveAppSession` in `src/lib/server/authz.ts`. A route/project/app/session ID is never authority by itself.
- **Kitchen roles**: `head_chef` and `chef` (with org owner treated as head chef in access queries). Head Chef can manage Kitchen profile/guidance/skills/default model, Kitchen secrets, and storage/access controls as exposed by routes/UI. Any authorised App member can use the app workspace and manage App-scoped secrets/skill overrides where the route allows.
- **Executive Chef** is an instance-wide superadmin (`platform_admins`, migration 0006) with raw SQL / sandbox bash console; actions are logged to `admin_actions`.

## Secrets

- Secrets are stored encrypted in D1 (`secrets` table) using AES-GCM with a key derived by SHA-256 from `SECRET_ENCRYPTION_KEY` (`src/lib/server/secrets.ts`). Values are write-only in normal UI flows; APIs return metadata/names, not values.
- **Scopes**: Kitchen secrets and App secrets. App secrets override same-name Kitchen secrets when resolving effective app environment.
- **Agent visibility**: `agent_visible` controls whether a secret is forwarded into the coding agent sandbox environment. Deploy-only/platform-operational secrets can be stored as Kitchen secrets with `agent_visible=false`; `effectiveKitchenSecrets` can read them server-side for platform operations, while `effectiveAppSecrets` only returns agent-visible secrets for sandbox/process env injection.
- **Never expose values** in source, committed config, prompts, URLs, browser state, SSE payloads, or logs. Names are safe to discuss.

## Current protection boundaries / known limits

- **Shell access is not a secret boundary.** Any secret injected into the agent sandbox environment can be read by code running in that sandbox. Prompting/masking is not sufficient. The next-phase spec calls for narrowly scoped, short-lived credentials or platform-mediated actions where possible.
- **Deploy credentials** currently resolve as Kitchen deploy-only secrets overriding platform Worker secrets (`CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`). They are used server-side for deploy routes and passed to sandbox wrangler commands; they should not be made agent-visible unless explicitly intended.
- **Wrangler config is project-controlled.** The project contains `wrangler.jsonc`; deploy now refuses if its `name` does not match the platform-expected `vibe-<appId>` worker name, reducing accidental cross-app targeting. It does not fully eliminate risk from arbitrary project scripts/build behavior run in sandbox with deploy credentials.
- **R2 source snapshots** exclude common sensitive files (`.env`, `.env.*`, `.dev.vars`, `.dev.vars.*`), VCS metadata, dependencies, and build output. This is defense-in-depth, not a guarantee; secrets should still never be written to source files.
- **Preview/prod separation** is incomplete. Apps can have D1 storage and Cloudflare deploys, but dev/preview/production credential/database separation and stronger deployment target ownership validation are next-phase work.

## Restore semantics

- R2 source snapshots persist an App's project directory tarball outside the disposable sandbox. They restore source files into a fresh sandbox before starter files are written.
- Snapshots **exclude** `.git`, dependencies, build output, and sensitive env files. They are **not** a complete Git backup and do not preserve full Git history/branch/remote/credential state or guarantee unsaved external side effects.
- Deploy, explicit save, and sandbox teardown are natural checkpoint opportunities; unexpected sandbox loss between checkpoints can lose unsaved work.

## Audit checklist (next-phase)

- [ ] Review encryption key management/rotation for `SECRET_ENCRYPTION_KEY`.
- [ ] Verify secrets never appear in logs, SSE, error messages, snapshots, exports, or committed files.
- [ ] Add tests for agent-visible vs deploy-only secret behavior.
- [ ] Minimise credentials injected into sandbox; prefer platform-mediated deploy/storage actions.
- [ ] Validate deploy target ownership outside project workspace where possible.
- [ ] Separate dev/preview/prod credentials and databases.
- [ ] Document member-visible data and least-privilege role matrix.
