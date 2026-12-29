# Portable Worker contract

This project is a standard Cloudflare Worker, not a Node.js service. Vibe Kitchen deploys an exact Git commit after validating this contract.

## Required structure

- `wrangler.jsonc` declares a JavaScript or TypeScript `main` entrypoint and a real `compatibility_date`.
- The entrypoint exports a default object with `fetch(request, env, ctx)`.
- Optional static files live in a declared assets directory. Assets use `binding: "ASSETS"` and are available as `env.ASSETS`.
- Optional D1 schema changes are immutable files named `migrations/0001_description.sql`, then `0002_next_change.sql`, and so on.

## Allowed Wrangler fields

Only `$schema`, `name`, `main`, `compatibility_date`, `compatibility_flags`, `assets`, `d1_databases`, `vars`, `minify`, and `observability` are portable.

The local `name` and D1 names/IDs are placeholders; Vibe Kitchen replaces them. At most one D1 declaration is allowed, with binding `DB` and `migrations_dir: "migrations"`.

Custom builds, routes, triggers, account IDs, environment overrides, R2, Durable Objects, Queues, Workflows, AI, Vectorize, Hyperdrive, and other bindings are not supported. Do not add them speculatively.

## Deployment URL

Vibe Kitchen disables `workers.dev` and preview URLs and attaches the exact `<worker-name>.vibe.kitchen` custom domain. The platform derives and returns `https://<worker-name>.vibe.kitchen`; repository configuration cannot select a different public target.

Cloudflare Access protects the App by default for Kitchen members, organisation owners, and Executive Chefs, using Vibe Kitchen's Better Auth OIDC provider. `/health` is the only public path override, used by deployment smoke checks, so keep it non-sensitive. Do not add authentication bypasses or put credentials in URLs.

## Dependencies and scripts

If `package.json` exists, commit `package-lock.json` too. This starter pins Wrangler 4.177.0. Only `dev`, `test`, `check`, and `typecheck` scripts are portable. Deployment does not run arbitrary package scripts or custom Wrangler build commands.

## Storage, secrets, and verification

- Use `env.DB` for persistent relational data and parameterized queries.
- Use `env.SECRET_NAME` for credentials. Names are safe to discuss; values are not. Never print, commit, or log values.
- `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` are reserved for platform deployment and cannot be App runtime secrets.
- Use `vars` only for non-secret public configuration. A public variable may not share a name with a runtime secret.
- Exact deployment uses `POST /api/kitchen/{appId}/deploy/commit` with a full 40-character commit SHA and an authenticated App member; it does not require OpenCode or Daytona.
- Never commit `.env*`, `.dev.vars*`, `.wrangler/`, `node_modules/`, or `.wrangler.vibe.jsonc`.
- Verify with `npm ci`, `npm run check`, local D1 migrations, and real HTTP requests against `npm run dev`.
- Do not run remote Wrangler commands. Vibe Kitchen owns deployment and production credentials.
