# Cloudflare container execution spike

An isolated experiment, not a provider or production feature. It exposes only a fixed `uname -a` probe over HTTP; the arbitrary command RPC is available only to a Worker holding the Durable Object binding. Network access is disabled. The binding-only RPC also offers a port proxy and non-waking status; there is no HTTP endpoint for either. The future application must check app authorization before calling the proxy. The isolated container has no persistence or credentials, and stopping it loses its files. No project data should be put into it.

Prerequisites: a Wrangler version and Cloudflare account supporting Durable Object containers; Docker and a local container runtime where required. Review Cloudflare's current container and Sandbox documentation and costs first. Configure a dedicated random `SANDBOX_PROBE_TOKEN` (at least 32 characters) as a local Wrangler secret, not in source control or logs. Then run from the repo root:

```
npx --yes wrangler@4.166.0 dev --config prototypes/cloudflare-sandbox/wrangler.jsonc
```

POST `/probe` with `Authorization: Bearer <token>`; do not put the token in a command history. An HTTP 200 with `exitCode: 0` confirms only that this isolated container executed one command. It does not validate OpenCode, previews, snapshot restore, lifecycle or production integration. The probe should remain isolated and should not be deployed to the live Vibe Kitchen Worker.

The main application currently expects an HTTP endpoint for OpenCode and uses per-request SvelteKit platform bindings. A complete provider must securely bridge those requests to a project-specific Durable Object, preserve work before idle termination, proxy authenticated preview traffic, provision tools and environment, and integrate file operations and deployment. Cloudflare's SDK 1.0 differs from the older SDK; see https://developers.cloudflare.com/sandbox/get-started/build-a-coding-agent-runner/ and https://developers.cloudflare.com/sandbox/previews/.

## Compatibility observed in this checkout

The repository's Wrangler 4.127.1 rejects `scheduling_policy: durable_object`. The isolated spike successfully bundled with Wrangler 4.166.0 using `npx --yes wrangler@4.166.0 deploy --dry-run --config prototypes/cloudflare-sandbox/wrangler.jsonc`. The main application dependencies have not been upgraded. Docker is not installed in this session, so container execution has not been tested. Do not interpret this as a working Cloudflare provider.

## Remaining integration

1. Provide a separate Worker entry point that exports both SvelteKit's handler and the Durable Object class; bind that class using a Wrangler version supporting the durable-object container policy. Keep the existing production config unchanged until this is verified.
2. Pass the project-specific binding into the provider with request context. The `cloudflareAgentTarget` and `cloudflarePreviewTarget` helpers in `src/lib/server/opencode/cloudflare-transport.ts` connect the resulting RPC proxy to the existing authorized OpenCode, event-stream, and preview routes.
3. Implement project initialization, OpenCode process startup/readiness, skills and secrets, file operations, export/restore, and concurrent provisioning. Avoid feeding arbitrary repository code broad deployment credentials.
4. Define how unsaved edits survive container idle/termination and test interruption and recovery. Existing R2 snapshots happen on deploy, teardown and explicit save, not every change; restoring an old snapshot after unexpected loss is not a guarantee of durability. Until this is solved, selection of the Cloudflare provider fails closed.
5. Test locally with Docker and compatible Wrangler, then in a separately configured Cloudflare account/environment. Verify authenticated previews, real model calls, sandbox stop/resume, snapshots, and project isolation before production use.

Transport unit tests: `node --test tests/unit/opencode-transport.test.mjs`. Project checks: `npm run check` and `npm run build`. The isolated spike bundles using the Wrangler 4.166.0 dry-run command above.

## Per-app binding bridge

`cloudflare-project.ts` provides a tested, binding-only handle for a canonical App UUID. It derives one Durable Object name per app and routes agent and preview requests to that app's bridge; it does not start a sandbox. The eventual request handler must call `requireAppAccess` before resolving this handle. The handle is not wired into provider selection: provisioning, persistence and an isolated live test remain prerequisites to enabling Cloudflare.

Run its isolation and validation tests with `node --test tests/unit/cloudflare-project.test.mjs`.

## Workspace adapter (not enabled)

`src/lib/server/opencode/cloudflare-provider.ts` maps the existing provider interface to an app-scoped RPC contract for startup, files, shell, source export and preview. It rejects traversal and preserves snapshot-read failures; deployment credentials are never passed to its sandbox. Request handlers pass their request-scoped platform binding to provider selection. The Cloudflare option requires either SvelteKit dev mode or a separately opted-in local build, plus `SANDBOX_PROVIDER=cloudflare`, `CLOUDFLARE_SANDBOX_EXPERIMENTAL=1` and a `CLOUDFLARE_SANDBOX` binding. Normal builds do not opt in.

`workspace.ts`, `workspace.wrangler.jsonc`, and `Dockerfile.workspace` contain an isolated implementation of the contract; the Worker has no public RPC endpoint. It seeds or restores source, starts pinned OpenCode, proxies ports and supports filesystem/shell operations. It deliberately refuses to start an already-provisioned workspace after unexpected container loss instead of silently starting empty. This is **not yet an integrated or verified provider**: it does not save every edit, doesn't apply kitchen skills or guidance, doesn't reconnect a stopped workspace, uses unrestricted container internet, and its generated seed is minimal. The real container and image naming/build have not been tested. Filesystem access now uses descriptor-relative no-follow operations, with a symlink-swap stress test, but archive restoration and hostile filesystem cases still need a comprehensive security review. Never use this experiment with real credentials or data, and do not configure it in production. Prototype container traffic may contact external sites.

`app-worker.ts` and `app.wrangler.jsonc` compose the built SvelteKit handler with the experimental binding and use explicitly local D1/R2 names; they are not production config. Build a dedicated local artifact with `VIBE_LOCAL_SANDBOX_BUILD=1 npm run build`, then use `npx --yes wrangler@4.166.0 dev --local --config prototypes/cloudflare-sandbox/app.wrangler.jsonc` with the local-only runtime variables above. **Never deploy that build or use real credentials/data.** They have not been tested with Docker. A Docker-less dry-run fails at the image-build step. `node --test tests/unit/cloudflare-provider.test.mjs tests/unit/cloudflare-workspace-files.test.mjs` tests the adapter with fake RPC stubs and executes the file-handling script locally; it is not an end-to-end container test. Before enabling the provider, implement and test safe per-app provisioning, durable recovery and credential handling. The existing snapshot callback can run concurrently across separate Worker instances; the Durable Object must refuse to replace an already-initialized workspace.

Restore stages work separately and retries a failed staging extraction without overwriting the existing project. Provisioning refuses an already-running uninitialized container and all public workspace RPCs refuse access before readiness, reducing the opportunity for agent-controlled processes to race restoration. A failed initialization attempts to clean up only the container started by that attempt; if cleanup or the process itself is interrupted, the next attempt fails closed until the isolated container is stopped. The container runtime's lifecycle/isolation guarantees have not been verified; do not use this experiment with sensitive project data or credentials. Kitchen guidance and selected skills are written on startup, but the starter project still lacks full parity with the Daytona provider.

## Isolated lifecycle experiment

The probe exposes a **binding-only**, explicit `checkpointAndStop` RPC. It saves a Cloudflare container snapshot and records its ID before stopping; a failed save or storage write leaves the container running. The next command restores that snapshot rather than silently starting empty. Commands and checkpoint calls are serialized and tested with simulated container/storage failures (`node --test tests/unit/cloudflare-lifecycle.test.mjs`). The original probe HTTP route does not expose this RPC. Wrangler 4.166.0 can bundle it with `--dry-run`; real snapshot creation and restoration have not been tested.

This experiment does not solve workspace persistence: unexpected termination, detached agent writes and preview traffic are not serialized or checkpointed, and Cloudflare snapshots are beta. Snapshots include the writable container filesystem and may include credentials; do not use real project data or secrets in this probe. Do not enable the Cloudflare provider on the basis of these tests.
