# Secrets and access model (current implementation)

This document describes the current Vibe Kitchen behavior as implemented in this repo. It is **not** a claim that the system is fully hardened; it is the baseline for the next-phase spec's secrets/permissions audit.

## Roles and authority

- **Authentication** is required for app/kitchen routes. Server routes resolve the Better Auth session and then authorise via control-plane records.
- **App access** is enforced on the server by `requireAppAccess` / `requireActiveAppSession` in `src/lib/server/authz.ts`. A route/project/app/session ID is never authority by itself.
- **Deployed App authentication** uses Better Auth as the OIDC provider behind Cloudflare Access, configured before storage or Worker deployment. Kitchen members, organisation owners, and Executive Chefs are allowed automatically, alongside custom email/domain rules. Kitchen chefs receive every App in their own Kitchen; Executive Chefs receive every App instance-wide. Users sign in with the existing Vibe Kitchen magic link and OAuth consent screen; this is not a separate App password system. `/health` alone is public for smoke checks. Membership and rules resync on deploys and access-rule changes. An Executive Chef registers the provider through `/executive`; client secrets stay server-side and only non-secret client/provider IDs are stored in D1.
- **Kitchen roles**: `head_chef` and `chef` (with org owner treated as head chef in access queries). Head Chef can manage Kitchen profile/guidance/skills/default model, Kitchen secrets, and storage/access controls as exposed by routes/UI. Any authorised App member can use the app workspace and manage App-scoped secrets/skill overrides where the route allows.
- **Executive Chef** is an instance-wide superadmin (`platform_admins`, migration 0006) with raw SQL, sandbox bash, and exact-commit App deployment controls. Executive deploys use the platform Cloudflare credential and the repository owner's existing GitHub authorization, require an audit comment, and are logged to `admin_actions`; they do not require switching user accounts or sharing Kitchen secrets.

## Secrets

- Secrets are stored encrypted in D1 (`secrets` table) using AES-GCM with a key derived by SHA-256 from `SECRET_ENCRYPTION_KEY` (`src/lib/server/secrets.ts`). Values are write-only in normal UI flows; APIs return metadata/names, not values.
- **Scopes**: Kitchen secrets and App secrets. App secrets override same-name Kitchen secrets when resolving effective app environment.
- **Agent visibility**: `agent_visible` controls only the legacy coding-agent sandbox environment. Deploy-only/platform-operational secrets can be stored as Kitchen secrets with `agent_visible=false`; `effectiveKitchenSecrets` can read them server-side for platform operations, while `effectiveAppSecrets` only returns agent-visible secrets for sandbox/process env injection.
- **Deployed runtime secrets**: `effectiveRuntimeSecrets` independently resolves all Kitchen/App values with deterministic App overrides. The exact-commit runner reconciles them after deployment and never places them in build `process.env`. `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` are reserved for platform operations, filtered from runtime state, and accepted only as Kitchen deploy-only credentials.
- **Never expose values** in source, committed config, prompts, URLs, browser state, SSE payloads, or logs. Names are safe to discuss.

## Current protection boundaries / known limits

- **Shell access is not a secret boundary.** Any secret injected into the agent sandbox environment can be read by code running in that sandbox. Prompting/masking is not sufficient. The next-phase spec calls for narrowly scoped, short-lived credentials or platform-mediated actions where possible.
- **Deploy credentials** come from the Kitchen deploy-only secrets `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`. They need Worker, D1, shared-zone custom-domain, and **Access: Apps and Policies Write** permissions. Executive Chef OIDC setup additionally uses the platform credential with **Access: Identity Providers Write**. The legacy route passes deploy credentials to its sandbox Wrangler process. The exact-commit route keeps them in fixed platform deployment steps only; App runtime values are streamed separately to post-deploy secret reconciliation and never share that environment.
- **GitHub OAuth tokens** stay in Better Auth's `account` table with AES-GCM token encryption enabled. `git_connections` caches only the account id and public username. The server-mediated Git client never sends tokens to sandboxes, browsers, Git URLs, archives, or logs. See `docs/git-repositories.md` for scope and rotation limitations.
- **Wrangler source config is not deployment authority.** The project contains `wrangler.jsonc`, but deploy/undeploy generates `.wrangler.vibe.jsonc` with the platform-assigned Worker name, an exact `<worker-name>.vibe.kitchen` custom domain, and the App-linked D1 database. The `workers.dev` subdomain and preview URLs are disabled. Repository-selected routes, triggers, and account-level bindings are removed. Wrangler runs with the Kitchen-owned Cloudflare token and account ID, which must be configured as Kitchen secrets for deploy and undeploy and must have permission to attach custom domains in the shared `vibe.kitchen` zone. Project build commands can access the Kitchen deploy token in the legacy sandbox.
- **Public App routing is a shared-account, small-fleet design.** It does not use Workers for Platforms, but it depends on the Kitchen credential administering both the Worker and the `vibe.kitchen` zone. Cross-account Kitchen routing is unsupported, and regular Workers currently limit the zone to 100 custom domains in total. Domain or Access configuration failure is returned as a failed deployment; there is no `workers.dev` or public-access fallback.
- **R2 source snapshots** exclude common sensitive files (`.env`, `.env.*`, `.dev.vars`, `.dev.vars.*`), VCS metadata, dependencies, and build output. This is defense-in-depth, not a guarantee; secrets should still never be written to source files.
- **Preview/prod separation** is incomplete. Apps can have D1 storage and Cloudflare deploys, but dev/preview/production credential/database separation and stronger deployment target ownership validation are next-phase work.

## Restore semantics

- R2 source snapshots persist an App's project directory tarball outside the disposable sandbox. Snapshot-only Apps restore them before starter files are written. Git-backed Apps restore a checkpoint only when its tagged base commit matches; otherwise the exact recorded Git commit is downloaded server-side.
- Snapshots **exclude** `.git`, dependencies, build output, and sensitive env files. They are **not** a complete Git backup and do not preserve full Git history/branch/remote/credential state or guarantee unsaved external side effects.
- Deploy, explicit save, and sandbox teardown are natural checkpoint opportunities; unexpected sandbox loss between checkpoints can lose unsaved work.

## Audit checklist (next-phase)

- [ ] Review encryption key management/rotation for `SECRET_ENCRYPTION_KEY`.
- [ ] Verify secrets never appear in logs, SSE, error messages, snapshots, exports, or committed files.
- [x] Add tests for runtime vs legacy agent-visible secret behavior, reserved platform names, and App overrides.
- [ ] Minimise credentials injected into the legacy sandbox; the exact-commit path now uses fixed platform-mediated steps.
- [x] Validate deploy Worker/routing/D1 target outside project-controlled config (live deployment verification still required).
- [x] Move exact-commit build/deploy execution into a fresh fixed-step container; live vertical slice and legacy cutover remain pending.
- [ ] Separate dev/preview/prod credentials and databases.
- [ ] Document member-visible data and least-privilege role matrix.
