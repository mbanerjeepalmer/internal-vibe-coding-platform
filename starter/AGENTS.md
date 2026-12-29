# Vibe Kitchen Worker contract

Build a standard Cloudflare Worker that Wrangler can deploy directly. Do not add a custom build command or framework-specific deployment magic.

## Served behavior

- `index.js` (or the `main` entrypoint in `wrangler.jsonc`) must export a default object with a `fetch(request, env, ctx)` handler.
- Only responses from that handler or configured static assets are served. Creating an HTML file alone does nothing.
- For static files, use `public/` and set `"assets": { "directory": "./public", "binding": "ASSETS" }`. Dynamic requests can call `env.ASSETS.fetch(request)`.
- This is the Workers runtime, not a Node.js server. Local disk and process-global state are not persistent storage.

## Configuration

Keep `wrangler.jsonc` within the portable contract in `CONTRACT.md`. The short version:

- Supported top-level fields: `$schema`, `name`, `main`, `compatibility_date`, `compatibility_flags`, `assets`, `d1_databases`, `vars`, `minify`, and `observability`.
- Do not add custom `build` commands, routes, triggers, account IDs, environment overrides, or additional Cloudflare bindings.
- The local `name` and D1 IDs are placeholders. Vibe Kitchen replaces them with the App-owned Worker and database at deployment time.
- Deployment disables `workers.dev` and preview URLs. The public App URL is the platform-derived `https://<worker-name>.vibe.kitchen`; do not add your own routes or routing settings.
- Deployed Apps require sign-in by default for Kitchen members, organisation owners, and Executive Chefs, using Vibe Kitchen's Better Auth OIDC provider behind Cloudflare Access. `/health` is public for deployment checks, so keep it non-sensitive; do not bypass or weaken Access or put credentials in URLs.
- The starter pins Wrangler 4.177.0. Run `npm ci` after changing the lockfile. If dependencies are needed, commit both `package.json` and `package-lock.json`. Only `dev`, `test`, `check`, and `typecheck` package scripts are portable; deployment does not run arbitrary package scripts.

## Persistent storage

The App's isolated D1 database is available as `env.DB`. Use parameterized queries such as `env.DB.prepare('SELECT ...').bind(value).all()`.

Put each schema change in a new immutable file named like `migrations/0001_create_tasks.sql`. Never edit an already-deployed migration. Test locally with:

```sh
npx wrangler d1 migrations apply DB --local
```

The zero UUID in the starter is local-only. Never replace it with a real database ID or run remote D1 commands.

## Secrets

Use runtime bindings such as `env.GOOGLE_MAPS_API_KEY`; refer to the variable name, never its value. Kitchen secrets are inherited and App secrets override the same name.

Never print or dump environment values, commit credentials, or put them in URLs, logs, prompts, or source. Ask the user to use Vibe Kitchen's write-only secret controls when a credential is missing. Public non-secret configuration belongs in `vars`.

## Verify before saying you are done

```sh
npm ci
npm run check
npm run dev
```

Exercise the actual `fetch` route or asset URL, and test any migration locally. Do not run `wrangler deploy` against a remote account; deployment belongs to Vibe Kitchen.
