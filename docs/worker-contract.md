# Vibe Kitchen Worker contract

> **Status, 2026-12-27:** this is the target portability contract. The canonical
> `starter/` template and pure validator are being introduced first. The existing
> sandbox deployment path is not yet wired to this validator, and exact-commit
> deployment without OpenCode/Daytona remains future work.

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
custom domains, and other account-level capabilities are outside the initial
contract. Each needs a separate explicit interface before it can be supported.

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

The current implementation still injects `agent_visible` secrets and Kitchen
deploy credentials into its legacy sandbox. Those are known gaps between the
current implementation and this target contract, not behavior the contract
endorses.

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

## Deployment unit

Deployment targets an **exact commit SHA**, not a mutable branch name or an
arbitrary local workspace. The intended sequence is:

1. Authenticate the user and authorise the App and repository.
2. Resolve and validate the requested commit and portable project files.
3. Apply pending D1 migrations to the App-owned database.
4. Generate platform-owned deployment configuration.
5. Deploy that exact source revision and record `deployed_commit` after success.
6. Perform an HTTP health check and report the revision and URL.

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

1. **Contract foundation (this slice):** documentation, `starter/`, validator,
   unit tests, and `npm run test:starter` in CI (validation, Wrangler dry-run,
   and dependency audit). Existing deployment behavior is unchanged.
2. **Enforcement:** wire validation into source import and deployment, align the
   legacy Wrangler version with the starter, and provide clear agent-readable
   errors and compatibility fixtures.
3. **Exact-commit deployment:** remove the OpenCode/Daytona requirement from the
   Git-backed deployment path and keep credentials platform-mediated.
4. **Live vertical slice:** external commit → deploy → HTTP → D1 persistence →
   secret rotation → redeploy of a new exact SHA.
