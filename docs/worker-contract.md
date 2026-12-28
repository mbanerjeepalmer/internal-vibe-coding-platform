# Vibe Kitchen Worker contract

> **Status, 2026-12-27:** the reference implementation includes contract
> validation, an exact-SHA endpoint, and a fixed-step container runner. The
> external-repository vertical slice passed in an isolated preview. Production
> rollout and the interactive GitHub OAuth flow remain pending. The legacy
> workspace deployment path remains unchanged for compatibility.

Vibe Kitchen supports one deliberately small application type: a standard
Cloudflare Worker that Wrangler can deploy directly from an exact Git commit.
The contract is intended to be understandable by an external coding agent without
knowledge of Vibe Kitchen's internal control plane.

## Repository shape

```text
app/
├── wrangler.jsonc       # Required portable Worker configuration
├── index.js|ts          # Or another declared main entrypoint
├── public/              # Optional static assets
├── migrations/          # Optional ordered D1 migrations
├── package.json         # Optional dependencies
└── package-lock.json    # Required when package.json exists
```

`starter/` is the canonical minimal example and pins Wrangler 4.177.0. The
legacy sandbox still uses 4.127.1; aligning that deploy tool is part of the
enforcement slice. JavaScript and TypeScript entrypoints are supported.
Static assets are optional; a Worker entrypoint is required.

## Configuration boundary

The portable config supports only:

- `$schema`, `name`, `main`, `compatibility_date`, and `compatibility_flags`;
- `assets`, with `binding: "ASSETS"` when used;
- one local-only `d1_databases` declaration using `binding: "DB"` and
  `migrations_dir: "migrations"`;
- non-secret public `vars`, `minify`, and basic `observability`.

The local Worker name and D1 names/IDs are placeholders. Vibe Kitchen replaces
them during deployment. Custom `build` commands, environment overrides, routes,
triggers, account IDs, and additional Cloudflare bindings are rejected by the
validator rather than silently accepted.

R2, Durable Objects, Queues, Workflows, Workers AI, Vectorize, Hyperdrive, cron,
repository-selected custom domains, and other account-level capabilities are
outside the initial contract. Each needs a separate explicit interface before it
can be supported. Vibe Kitchen itself assigns the App's public custom domain as
described below.

## Runtime interfaces

### HTTP and assets

The entrypoint exports a standard Worker handler:

```js
export default {
	async fetch(request, env, ctx) {
		return Response.json({ ok: true });
	}
};
```

Only Worker responses and configured assets are served. With assets configured,
dynamic code can call `env.ASSETS.fetch(request)`. This is the Workers runtime,
not a Node.js server; local disk and process-global state are not persistent.
Deployments must expose `GET /health` with a 2xx response; the smoke check uses
that endpoint rather than assuming an asset root exists.

### Deployment URL

Every deployment uses platform-owned routing:

- `workers_dev` and `preview_urls` are both `false`;
- the only route is the exact custom domain `<worker-name>.vibe.kitchen`;
- the returned URL is derived as `https://<worker-name>.vibe.kitchen`, never
  scraped from Wrangler output.

Cloudflare creates the exact hostname's DNS record and certificate; no wildcard
DNS record or Workers for Platforms subscription is required. A successful
redeploy also disables the Worker's previous `workers.dev` and preview routes.

This low-cost routing is for the current shared-account rollout. The Kitchen
deploy credential must be allowed to administer the App Worker and attach custom
domains in the `vibe.kitchen` zone, including the required DNS/certificate
changes. Cross-account Kitchen routing is not supported by this implementation.
If domain attachment fails, deployment fails rather than falling back to
`workers.dev`.

Regular Workers currently allow **100 custom domains per zone**, shared with the
control plane and any other hostnames in `vibe.kitchen`. This is suitable for a
personal/small-fleet installation, not unlimited-scale multi-tenancy.

### Automatic authentication

Before storage or Worker deployment, Vibe Kitchen creates or updates a
Cloudflare Access Application for the exact App hostname. Its default allow-list
contains every Kitchen member and organisation owner, plus any additional email
or email-domain rules configured on the App. Removing the last additional rule
returns to that automatic policy; it does **not** make the App public. If no
users are authorised, the policy explicitly denies everyone.

Better Auth is the OIDC identity provider; there is no separate App password
system. An Executive Chef uses `/executive` to register the OAuth client and its
Cloudflare identity provider. Users sign in with the existing Vibe Kitchen magic
link and approve the OAuth consent screen. Tokens use RS256 and authorization
codes use PKCE. App Access applications are restricted to the stored Better Auth
provider with `allowed_idps`.

The OAuth client secret is hashed by Better Auth and sent only server-side to
Cloudflare during setup; it never enters browser state or logs. D1 stores only
the non-secret client/provider IDs in `platform_oidc_config`. Membership and
custom rules are refreshed on each deploy and when an access rule changes. When
a Worker ID is known, its Worker destination is protected too, including any
older `workers.dev` route during migration.

The exact `/health` path is a public Access destination override so deployment
smoke checks can run without a user session; keep its response non-sensitive.
All other App paths require Access authentication by default. Missing setup
aborts deployment with `OIDC_NOT_CONFIGURED`; other Access failures use
`ACCESS_CONFIGURATION_FAILED`. There is no public fallback. App deployment needs
**Access: Apps and Policies Write**, while the Executive Chef's one-time provider
setup also needs **Access: Identity Providers Write**.

### Persistent storage

Every App has one isolated D1 database available as `env.DB`. It is not the Vibe
Kitchen control-plane database. Application queries should use prepared,
parameterized statements.

Schema changes use new, immutable files such as
`migrations/0001_create_tasks.sql`. Vibe Kitchen applies pending migrations to
the App-owned database before deployment. Agents use Wrangler's `--local` D1
commands for development and never select a remote database themselves.

The platform's private `APP_SOURCE` recovery bucket is not an application storage
binding. Application R2 storage requires a future separate contract.

### Secrets and public configuration

Sensitive values use runtime bindings such as `env.GOOGLE_MAPS_API_KEY`. Kitchen
secrets are inherited by its Apps; an App secret overrides the same Kitchen name.
Agents and repositories may contain variable **names**, never values.

The target boundary is runtime-only injection: secret values must not enter Git,
prompts, logs, browser state, or an external agent's shell. Public non-secret
values belong in `vars`. Platform deploy credentials are separate from App
runtime secrets and are never application bindings.

The legacy workspace sandbox still injects `agent_visible` secrets and Kitchen
deploy credentials. The exact-commit path does not: it resolves runtime secrets
independently of `agent_visible`, keeps them out of build environment variables,
and streams them only to Wrangler's post-deploy secret reconciliation command.
`CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` are reserved for platform
operations and are never App runtime secrets; they are accepted only as Kitchen
deploy-only credentials. Public `vars` that collide with a runtime secret name
are rejected before storage or compute is provisioned.

### Tools

Agents use standard local tools:

```sh
npm ci                         # when locked dependencies exist
npm run dev                    # wrangler dev in the canonical starter
npm run check                  # wrangler deploy --dry-run
npx wrangler d1 migrations apply DB --local
```

A future platform-mediated installer must use `npm ci --ignore-scripts`; root
package scripts and dependency lifecycle scripts are not deployment authority.

Vibe Kitchen provides deployment, secret-name metadata, storage management, and
log/access controls through authenticated platform interfaces. External agents
do not receive remote Wrangler credentials or arbitrary platform shell access.

### Exact-commit deployment API

```http
POST /api/kitchen/{appId}/deploy/commit
Content-Type: application/json

{"commit":"<full 40-character Git commit SHA>"}
```

The caller needs a valid Better Auth session, App membership, a linked GitHub
repository, and Kitchen deploy credentials. The server downloads that exact
commit, validates it before creating storage or compute, and returns `revision`,
`success`, `deployed`, `url`, `healthStatus`, and a redacted `log`. The smoke
check requires a 2xx response from the public `/health` Access override on the
Vibe Kitchen App URL and retries for approximately one minute to allow
custom-domain routing and certificate provisioning to propagate.

`success: false` with `deployed: true` is a **partial deployment**: Wrangler
accepted the Worker, but a later secret, cleanup, smoke-check, or metadata step
failed. Clients must surface that state and must not assume rollback occurred.
Contract violations return HTTP 422 with structured `issues`.

The runner uses a fresh managed Node 24 container per App and serialized calls.
It performs only fixed argv steps: pinned Wrangler 4.177.0 installation, archive
extraction, platform config writing, `npm ci --ignore-scripts` when needed, D1
migrations when SQL files exist, Wrangler deploy, and runtime-secret reconciliation. Each command has
a five-minute ceiling. The container is destroyed afterward; source and
credentials are not written to Durable Object storage. The control plane enables
`global_fetch_strictly_public` so smoke requests use public Workers routing
rather than a restricted same-zone origin fetch.

## Deployment unit

Deployment targets an **exact commit SHA**, not a mutable branch name or an
arbitrary local workspace. The intended sequence is:

1. Authenticate the user and authorise the App and repository.
2. Resolve and validate the requested commit and portable project files.
3. Create or update automatic Cloudflare Access authentication.
4. Apply pending D1 migrations to the App-owned database.
5. Generate platform-owned deployment configuration.
6. Deploy that exact source revision and record `deployed_commit` after success.
7. Perform an HTTP health check and report the revision and URL.

A Git push alone does not deploy. An authenticated manual trigger is the first
interface; a signature-verified GitHub webhook can be added later. Git pull is
only needed for the optional browser-editing workspace, not for exact-commit
deployment. Until that path exists, the live GitHub pull test remains a
prerequisite for the current editor-integrated workflow, not proof of
external-agent deploy readiness.

## Validation and implementation slices

`validateWorkerProject()` in `src/lib/server/worker-contract.ts` is a pure
validator. It checks configuration, entrypoints, paths, sensitive files, migration
names, public variables, and package scripts/lockfiles. It returns structured
issues and performs no network or deployment operations.

The implementation order is:

1. **Contract foundation:** complete — documentation, `starter/`, validator,
   unit tests, and `npm run test:starter` in CI.
2. **Enforcement:** implemented for the exact-commit endpoint, including
   validation before storage/compute and public/secret collision checks. Legacy
   workspace enforcement and Wrangler alignment remain cutover work.
3. **Exact-commit deployment:** implemented with a fixed-step container runner,
   runtime-secret reconciliation, smoke checks, and exact-SHA metadata.
4. **Live vertical slice:** verified in an isolated preview with two exact
   SHAs — HTTP and static assets, a locked dependency, D1 persistence across
   deploys, runtime-secret rotation and deletion, exact-SHA metadata, and log
   redaction. Interactive GitHub OAuth and production rollout remain separate
   verification steps.
