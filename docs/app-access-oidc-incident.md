# App access and OIDC incident

Date: 2026-12-29

## Current status

- Romanian Reader is deployed at https://vibe-60ef99d8-c07d-4d6c-8c86-2460f12141a0.vibe.kitchen.
- The deployed App and its dashboard page both work for `banquetapptesting@gmail.com` and `mbanerjeepalmer@gmail.com`.
- The dashboard App page is https://vibe.kitchen/apps/60ef99d8-c07d-4d6c-8c86-2460f12141a0.
- The current deployed App commit is `ef6cdd4d8151232a1827bca149275a423d8d682d`.
- Latest successful deployment: `669e2d30-4497-446c-a676-0651f565bd51`.
- `/health` on the new hostname returns 200. The old `*.workers.dev` hostname returns 404.
- **Remaining action:** rotate the GitHub OAuth client secret described below. Do not treat that rotation as optional.

## Symptoms investigated

1. The deployed App returned `Failed to fetch user/group information from the identity provider`, followed at a later attempt by `User email was not returned`.
2. `banquetapptesting@gmail.com`, although present in `platform_admins`, received `404 App not found, or you do not have access to it` on the dashboard App page.
3. A normal request continued to receive the dashboard 404 after the authorization fix because the response was cached at the edge.

## Root causes and changes already deployed

### 1. SvelteKit blocked the server-to-server token POST

SvelteKit's form CSRF check rejected the token request before Better Auth received it. Requests without an `Origin` header were also rejected. This produced Cloudflare diagnostic error `oidc.token_exchange.invalid_response`.

`scripts/finalize-worker.mjs` now routes **only** `POST /api/auth/oauth2/token` directly to Better Auth in the generated Worker. Other routes retain SvelteKit's normal CSRF handling. Better Auth still validates every supplied origin.

`src/lib/server/auth-origins.ts` supplies Better Auth with the request origin and the callback origin stored in `platform_oidc_config`. Unrelated origins remain untrusted. The finalizer is idempotent; two consecutive builds were verified.

### 2. ID tokens did not contain email

Better Auth's authorization-code flow placed profile and email claims only in UserInfo. Cloudflare Access read the ID token and reported `identity_built.missing_email`.

`src/lib/server/oauth-provider.ts` now uses `customIdTokenClaims` to add `name`, `email`, and `email_verified` when the corresponding scopes are granted. Scope filtering has unit coverage.

### 3. Deployed App allowlists omitted Executive Chefs

`src/lib/server/app-access-policy.ts` now includes `platform_admins` in automatic Access policies:

- Kitchen `chef` and `head_chef` roles receive every App in their own Kitchen.
- Organisation owners are included.
- Executive Chefs receive every App instance-wide.

Membership and custom rules resync on deploys and access-rule changes. Removing additional rules does not make an App public.

### 4. Dashboard authorization omitted Executive Chefs

The dashboard used a different query from the deployed App's Access policy. `getAppAccess` now lives in `src/lib/server/app-access-control.ts` and joins `platform_admins`, granting those users the `head_chef` role. `src/lib/server/control-plane.ts` re-exports it for existing callers.

Tests cover an Executive Chef, a Kitchen member, an organisation owner, and an unrelated user.

### 5. The dashboard 404 was cached

After the query fix, a request with `cache-control: no-cache` returned 200 while an ordinary request still returned the old 404. The language App's dashboard prefix was purged with `cf cache purge`:

```sh
npx cf cache purge --zone vibe.kitchen \
  --body '{"prefixes":["vibe.kitchen/apps/60ef99d8-c07d-4d6c-8c86-2460f12141a0"]}' \
  --force
```

A normal request then returned 200 with `Head Chef`. If another stale response appears, retest with a fresh context and `cache-control: no-cache` before changing authorization code again.

## Verification already completed

- Direct production token exchange returned 200.
- RS256 signature verification succeeded.
- UserInfo returned 200 with subject and email.
- A complete Access login with `banquetapptesting@gmail.com` reached `/cdn-cgi/access/authorized` and loaded the Romanian Reader UI.
- The Access policy contains both current Executive Chef email addresses.
- A normal dashboard request returned 200 with `Head Chef` after the cache purge.
- The old `workers.dev` health URL returns 404.
- The dashboard change passed 111 unit tests, type checking, and the production build/CI workflow.

## Remaining problem: exposed GitHub OAuth client secret

A `cf workers get ivcp-opencode-wiring` metadata response included `previews_base_config.env.GITHUB_CLIENT_SECRET.text` in plaintext. The local output was deleted and the value was not reused. **Treat that OAuth client secret as exposed and rotate it.** Do not print or commit the old or new value.

### Required rotation steps for the next agent

1. In GitHub, open **Settings → Developer settings → OAuth Apps → Vibe Kitchen** and reset the client secret.
2. Update the production Worker secret through a hidden prompt, not argv, chat, a file, or logs:

   ```sh
   npx wrangler secret put GITHUB_CLIENT_SECRET
   ```

   Enter the new value only when Wrangler prompts for it.
3. Rotate the secret in any other environment that shares this OAuth client. Do not commit `.dev.vars` or repository secret values.
4. Verify the GitHub connection with an authorized App member using the existing Git status interface. Do not print access tokens or repository credentials.
5. Review GitHub OAuth and Worker audit logs for unexpected use. Revoke active sessions/tokens if there is evidence of misuse.
6. Avoid `cf workers get` for further troubleshooting because its metadata response included plaintext preview configuration. Use `npx wrangler secret list` for **names only**, or a script that explicitly redacts all secret fields.

The previous deploy token remains available for the existing Kitchen flow. Do not disable it until that flow has been migrated and verified. Executive deploys already use the newer platform credential and the repository owner's existing GitHub authorization, so they do not require account switching.

## Useful files for continued work

- `scripts/finalize-worker.mjs` — endpoint-specific tokenExchange wrapper and Durable Object export.
- `src/lib/server/auth-origins.ts` — Better Auth trusted-origin resolution.
- `src/lib/server/oauth-provider.ts` — RS256 provider and ID-token claims.
- `src/lib/server/oauth-setup.ts` — server-side provider registration and team-domain detection.
- `src/lib/server/app-access-policy.ts` — deployed App Access policy convergence.
- `src/lib/server/app-access-control.ts` — dashboard App authorization.
- `src/lib/server/control-plane.ts` — existing control-plane exports.
- `src/routes/executive/+page.svelte` — OIDC setup and audited executive deploy forms.
- `src/routes/executive/oidc-setup/+server.ts` — secret-preserving OIDC setup endpoint.
- `src/routes/executive/apps/[appId]/deploy/+server.ts` — audited exact-commit executive deployment.
- `migrations/0016_better_auth_oauth_provider.sql` — OAuth/JWKS tables.
- `migrations/0017_platform_oidc_config.sql` — non-secret provider identifiers.
- `migrations/0018_admin_action_deploy.sql` — deployment audit action type.

## Deployment note

The newer language-repository branch head (`77fef73ff78bc50419c3a684990366fcefbcd565`) was **not** deployed because its `package.json` reintroduces the contract-rejected `sync:pdfjs` and `tutor` scripts. The currently deployed, previously verified commit is `ef6cdd4d8151232a1827bca149275a423d8d682d`. Validate the Worker contract before deploying a newer commit.
