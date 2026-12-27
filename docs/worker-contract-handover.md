# Worker contract implementation handover

Date: 2026-12-27
Branch: `feat/implement-worker-contract`
Pull request: [#14 — Implement exact-commit Worker deployments](https://github.com/mbanerjeepalmer/internal-vibe-coding-platform/pull/14)

## 1. Executive state

The portable Cloudflare Worker contract now has a working reference implementation and a successful isolated live vertical slice. The implementation supports authorized deployment of an exact Git commit without OpenCode or Daytona.

**The implementation is not merged or deployed to production.** PR #14 is open and mergeable. Production `main` remains at `7553b1d39edaa97c891b8ebfa493fce8e6c0093a`, which includes the contract document, canonical starter, and validator foundation, but not the exact-commit runner.

Current production checks:

- `https://vibe.kitchen/` → HTTP 200
- `https://vibe.kitchen/signin` → HTTP 200
- `https://vibe.kitchen/contract.md` → HTTP 200, `text/markdown; charset=utf-8`

## 2. Git and CI state

| Item | Current state |
|---|---|
| Local branch | `feat/implement-worker-contract` |
| Local worktree | Clean at the time of writing; run `git log -1` for the current head |
| Remote feature branch | Synchronized with the local branch at the time of writing |
| PR | #14, open, not draft, mergeable, `CLEAN` |
| Main implementation commits | `13b0cb1` implementation, `5a5d605` Workers fixes and live verification, `01d3a54` handover note |
| Latest CI | See the PR’s authoritative `statusCheckRollup`; implementation run `52120237558` and handover run `52124375395` both passed |
| CI evidence | [Implementation run](https://github.com/mbanerjeepalmer/internal-vibe-coding-platform/actions/runs/52120237558) and [handover run](https://github.com/mbanerjeepalmer/internal-vibe-coding-platform/actions/runs/52124375395) |
| Production `main` | `7553b1d39edaa97c891b8ebfa493fce8e6c0093a` |
| Earlier merged work | PR #12 at `754331b` (Git foundation), PR #13 at `7553b1d` (contract foundation and public document) |

The final CI job ran `npm ci`, `npm run check`, `npm run test:unit`, `npm run test:starter`, and `npm run build` successfully. The production deploy job was correctly skipped for the pull request.

## 3. What is implemented

### Public contract and validation

- `docs/worker-contract.md` defines the portable Worker model and is served publicly at `/contract.md` from the same source file.
- `starter/` is a self-contained canonical project with a standard `fetch` handler, `/health`, local D1 configuration, migrations guidance, secret-name guidance, and Wrangler 4.177.0 locked with zero known vulnerabilities.
- `src/lib/server/worker-contract.ts` validates configuration, entrypoints, assets, paths, sensitive files, migration names, public variables, package scripts, and lockfiles.
- `prepareWorkerDeployment()` in `src/lib/server/worker-deployment.ts` validates and packages the exact Git tree before any storage or compute is provisioned.

Rejected before provisioning:

- Custom Wrangler build commands and arbitrary package scripts;
- Routes, triggers, account IDs, environment overrides, and unsupported Cloudflare bindings;
- Unsafe paths, dependency/VCS state, `.env*`, `.dev.vars*`, and generated deployment config;
- Missing entrypoints or asset files, invalid migration names, and missing lockfiles;
- Public `vars` that collide with runtime secret names;
- `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` as public variables or App runtime secrets.

### Exact-deployment API

```http
POST /api/kitchen/{appId}/deploy/commit
Content-Type: application/json

{"commit":"<full 40-character Git commit SHA>"}
```

The endpoint requires:

- A valid Better Auth session;
- App membership resolved by `requireAppAccess`;
- A linked GitHub repository and authorized GitHub access;
- Kitchen-owned `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` deploy credentials;
- The `WORKER_BUILDER` Durable Object binding.

The ID in the URL is never treated as authority. Contract failures return HTTP 422 with structured `issues`. Missing credentials return HTTP 409. Runner failures return HTTP 502. A partial deployment is explicitly represented as `success: false, deployed: true`.

### Control-plane sequence

1. Validate the full commit SHA and App repository link.
2. Download the exact commit through the server-side GitHub client.
3. Validate and archive the project before creating D1 storage or compute.
4. Resolve runtime secrets and reject public/secret name collisions.
5. Reuse or create the App-owned D1 database and generate platform-owned Wrangler config.
6. Call the App-specific `WorkerBuildRunner` Durable Object.
7. Require a 2xx response from the deployed Worker’s `/health` endpoint.
8. Only then record `deployed_commit` and best-effort Access metadata.

`markRepositoryDeployed()` no longer requires `base_commit == deployed_commit`, so an external commit can be deployed without changing the editor workspace’s base.

### Container runner

`WorkerBuildRunner` serializes calls per App and uses a fresh `cloudflare/debian-trixie` managed Node 24 container with `standard-1` resources. It performs only fixed argv steps:

1. Install Wrangler 4.177.0 globally.
2. Create `/workspace`.
3. Extract the validated archive.
4. Write `.wrangler.vibe.jsonc` generated by the control plane.
5. Run `npm ci --ignore-scripts --no-audit --no-fund` when `package.json` exists.
6. Apply D1 migrations only when SQL files exist.
7. Run Wrangler deploy.
8. List and reconcile runtime secrets with `wrangler secret bulk`.
9. Destroy the container.

Each command has a five-minute ceiling. Output is drained with per-stream caps, total logs are capped, and credentials/runtime values are redacted. Durable Object RPC has no hard wall-time limit while the caller remains connected, but disconnect and eviction behavior has not been live-tested.

No source, credentials, or runtime secret values are written to Durable Object storage.

### Storage and secrets

- Every App has an isolated D1 binding as `env.DB`; the platform owns its ID and name.
- SQL migrations are optional and run only when present.
- `effectiveRuntimeSecrets()` resolves Kitchen and App values independently of legacy `agent_visible`, with App values overriding Kitchen values.
- `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` are accepted only as Kitchen deploy-only credentials. They are filtered from App runtime state and rejected for other secret scopes.
- App runtime values are **not** placed in build `process.env`. They are streamed only to post-deploy secret reconciliation.
- Existing remote secrets are listed and stale names are deleted, so rotation and removal converge to the desired state.
- The legacy workspace path still injects `agent_visible` secrets and Kitchen deploy credentials into its sandbox. That legacy boundary has not been cut over.

### Smoke checks and metadata

- The control plane enables `global_fetch_strictly_public` so same-zone smoke requests use public Workers routing.
- Native fetch is bound to `globalThis` in both the GitHub client and smoke check, avoiding Workers `Illegal invocation` errors.
- GitHub requests include `User-Agent: Vibe-Kitchen/1.0`.
- Smoke checks use `/health`, require a 2xx response, send `cache-control: no-cache`, and make up to 12 attempts five seconds apart.
- `deployed_commit` is written only after a successful smoke check. Later secret, cleanup, smoke, or metadata failures remain visible as partial deployments.

### SvelteKit integration

- `npm run build` runs `vite build` and then `scripts/finalize-worker.mjs`, which appends the Durable Object export after SvelteKit finishes. Wrangler resolves `cloudflare:workers` during its own bundle step.
- `npm run types` runs Wrangler type generation with `--include-main-module=false` and then `scripts/finalize-worker-types.mjs`, which points the runner generic at the source class rather than generated JavaScript. This prevents svelte-check from analyzing `.svelte-kit` output.
- `wrangler.jsonc` now uses compatibility date `2026-12-27` and flags `nodejs_compat` and `global_fetch_strictly_public`.

## 4. Verification evidence

### Automated checks

- **71 unit tests passed.**
- Full Playwright suite: **9 passed, 1 skipped**.
- Typecheck: zero errors; 13 pre-existing Svelte warnings in five files.
- Production build: passed.
- Wrangler deploy dry-run: passed and reported `WORKER_BUILDER` plus its container.
- `npm run test:starter`: clean install, Wrangler dry-run, and **zero dependency vulnerabilities**.
- Unit tests pass both before and after installing starter dependencies.

### Live isolated preview

The live slice used a separate preview control-plane Worker, disposable D1 databases, an R2 bucket, and a private fixture repository. No production control-plane data was touched.

| Check | Result |
|---|---|
| Initial complete fixture SHA | `44faedc1fa317df23e1ab5df57749ff127c5a4a9` deployed successfully |
| Rotated fixture SHA | `b3bc93ad24cb22a5f45672af0162ccf525875a46` deployed with HTTP 200 and health status 200 |
| Static assets | `/` returned the fixture HTML marker |
| Locked dependency | `/health` returned `dependencyOk: true` |
| D1 migration | `0001_items.sql` applied successfully |
| D1 persistence | `persistence-check` / `durable-row` was inserted before rotation and read back afterward |
| Initial runtime secret | `/health` returned `secretMatches: true` |
| Rotated runtime secret | `/health` returned `secretMatches: true` with `rotation: 2` |
| Stale secret deletion | `/health` returned `obsoleteRemoved: true`; only `RUNTIME_SECRET` remains |
| Metadata | `base_commit` stayed at `44faedc…`; `remote_commit` and `deployed_commit` advanced to `b3bc93…` |
| Log redaction | No plaintext initial/rotated/obsolete runtime values, Cloudflare token/account ID, or GitHub token was found in either deployment log |

Final health response:

```json
{
  "ok": true,
  "rotation": 2,
  "database": true,
  "dependencyOk": true,
  "secretMatches": true,
  "obsoleteRemoved": true
}
```

An earlier invalid fixture commit, `53e2899faea5e142dc3df5c4b6ff3999102921ea`, contained only `package-lock.json` because a shell variable was not exported to the fixture-writing Node process. It was corrected with the complete commit above and was not used for the successful verification.

## 5. Root causes found and fixed

1. **Workers `Illegal invocation`:** native fetch was called with the client as its receiver. Default fetch is now bound to `globalThis` in `GitHubClient` and the smoke check, with a regression test.
2. **GitHub 403:** the client lacked an explicit User-Agent. It now sends `Vibe-Kitchen/1.0`.
3. **Cloudflare error 1042:** same-zone Worker-to-Worker fetch requires public routing. The control plane now enables `global_fetch_strictly_public`.
4. **Propagation-time 404s:** the smoke check now requires 2xx rather than “not 5xx,” uses `/health`, bypasses cache, and retries for approximately one minute.
5. **Optional migrations:** repositories without SQL files skip only the migration step; `env.DB` remains available.
6. **Credential boundaries:** platform deploy credentials are reserved and filtered from runtime state; public/secret collisions are rejected before provisioning.
7. **Fixture authentication:** HTTPS required `__Secure-better-auth.session_token`. This was a fixture issue, not an application authorization bug.
8. **Fixture repository:** an unexported shell variable initially wrote files under `undefined/`. Those files were moved into the clone and a complete commit was pushed.

Temporary response-body and verbose diagnostic logging was removed after diagnosis. Remaining stage markers and error-class logging do not include error payloads or credentials.

## 6. Preview resources left for inspection

These resources still exist. Identifiers are not authorization; a new session must authenticate and authorize every operation.

| Resource | Identifier |
|---|---|
| Preview control-plane Worker | `ivcp-contract-preview-1798377895` |
| Preview control-plane URL | `https://ivcp-contract-preview-1798377895.mbanerjeepalmer-cloudflare.workers.dev` |
| Generated App Worker | `vibe-1a82fd43-aa1a-4c9f-b875-42e2dc4f4f7a` |
| Generated App URL | `https://vibe-1a82fd43-aa1a-4c9f-b875-42e2dc4f4f7a.mbanerjeepalmer-cloudflare.workers.dev` |
| App ID | `1a82fd43-aa1a-4c9f-b875-42e2dc4f4f7a` |
| Private fixture repository | `mbanerjeepalmer/vibe-contract-test-1798377895` |
| Control-plane D1 | `vibe-contract-1798377895-control` (`1a17ce55-ea5a-4e44-bbc6-ec0c6458ee70`) |
| App-data D1 | `vibe-contract-1798377895-app-data` (`6882ce3e-9af3-4ed2-a8b6-12ed818b212a`) |
| Source R2 bucket | `vibe-contract-1798377895-source` |

The two temporary Cloudflare API tokens created for the test were revoked. Fixture cookie/environment files and temporary SQL were removed. The GitHub fixture token was encrypted before insertion, and its temporary SQL file was deleted. **No credentials are included in this note.**

Do not delete the preview Worker, D1 databases, R2 bucket, or repository without explicit approval.

## 7. Remaining work and limitations

### Required before production claims

- Review and decide whether to merge PR #14. The first production rollout creates the Durable Object/container application and changes the compatibility date/flags.
- Complete the **interactive GitHub OAuth flow** with a real user. The live slice used an encrypted fixture account token, so `linkSocial`, callback handling, and revoked-token behavior remain unverified.
- Run the same vertical slice against the production control plane only after an explicit production rollout decision.

### Functionality not yet implemented

- No exact-commit UI beyond the API.
- No exact-commit undeploy endpoint; legacy undeploy still uses the sandbox provider.
- No GitHub webhook or machine-specific deployment credential. The current trigger is an authenticated manual API request.
- No legacy contract enforcement or cutover for existing workspace Apps.
- No legacy Wrangler alignment yet: the sandbox constant remains 4.127.1 while the starter/runner uses 4.177.0.
- No new exact-path R2 checkpoint write; Git remains canonical for this path, while legacy R2 behavior is unchanged.

### Hardening and operational checks still needed

- Review outbound Internet access in the build container. It is required for npm and Cloudflare APIs, but a narrower egress allowlist is future work.
- Confirm there is no source-controlled execution vector during build. Custom builds and dependency scripts are disabled, but this deserves security review before untrusted public use.
- Test client disconnect, Durable Object eviction, and build cancellation. The per-App queue is in memory, and no durable deployment-status protocol exists yet.
- Test large repositories, many secrets, revoked GitHub tokens, protected branches, and concurrent deployments.
- Local Vite does not emulate the internal Durable Object. The local Docker daemon was unavailable, but the real remote container path was verified instead.

## 8. Safe commands for the next session

```sh
git status --short --branch
gh pr view 14 --json state,mergeable,mergeStateStatus,headRefOid,statusCheckRollup,url
gh run view 52120237558 --json status,conclusion,url
curl -I https://vibe.kitchen/contract.md
gh repo view mbanerjeepalmer/vibe-contract-test-1798377895
```

Do not print or reuse any old tokens, cookies, fixture secrets, or protected temporary files. They were revoked or removed for a reason.
