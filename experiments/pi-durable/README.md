# Pi Durable local spike

A small standalone experiment, not a Vibe Kitchen agent backend. It exercises the real Pi Durable 1.6 harness and coding tool with a scripted faux model, writing only to an OS temporary directory. No provider credentials or network calls are used by the smoke test.

```sh
cd experiments/pi-durable
npm ci
node smoke.mjs
```

The smoke test checks a tool call that writes a file, a successful response, reopening a SQLite-backed conversation, and retrying an already completed submission with the same request ID. It does **not** test mid-turn crash recovery, simultaneous clients, the OpenCode web protocol, real models, Daytona or Cloudflare sandboxes. Node 24 was used.

## Integration work still required

- The production UI consumes OpenCode-specific session, model, permission and resumable SSE payloads. Build an agent-neutral application contract and an adapter for Pi Durable's views/events, or migrate the UI; do not pretend the two event formats are interchangeable. Preserve server-side app authorisation for every endpoint.
- Choose and persist a backend per conversation. Do not pass an OpenCode session ID to Pi or silently replace a live conversation when changing backend. Make an explicit fresh conversation on switch, preserving the prior one.
- Pi Durable is the harness, not a ready-made coding server. The spike uses the Node execution environment. Production tools must address the selected isolated sandbox, independent of the Pi harness location, and protect access to workspaces and credentials.
- Cloudflare offers PiHarness, backed by Durable Object SQLite and lifecycle wakeups: https://developers.cloudflare.com/agents/harnesses/pi/. A sandbox needs its own execution integration: https://developers.cloudflare.com/agents/tools/sandbox/. Validate both providers (Daytona and Cloudflare), transport, authentication, workspace lifetime and cancellation.
- Pi's harness state and workspace files are separate. Test loss/recreation of either independently, duplicate requests, reconnection and an interruption during a shell operation. Do not automatically retry irreversible effects. The demo's completed-request retry is not proof of crash recovery.
- Pin compatible Pi and `agents` SDK versions. The Cloudflare docs warn that Pi minor upgrades can make storage unreadable by the older version, complicating rollback. Test migration and recovery before deployment.
- Production model credentials should stay outside an agent-controlled shell where feasible. The demo uses a faux provider and validates no real provider access.

## Local interactive precursor

`run.mjs` runs a real Pi Durable conversation directly on a trusted local machine, persisting history and coding-tool state to SQLite:

```sh
export OPENAI_API_KEY='...'
export PI_MODEL='your-openai-model-id'
node run.mjs /absolute/path/to/isolated/workspace /absolute/path/outside/workspace/session.sqlite 'Your task'
```

Only use an isolated, trusted workspace and a dedicated low-privilege account. This is **not a security sandbox**: its shell runs with the user's filesystem, network and environment permissions, including access to credentials. It has no server authentication or streaming UI and must not be exposed as a service. Do not give it production credentials. The state file holds conversation data; protect it, keep it out of the repository and back it up. The initial model and workspace are saved in the conversation: use a new state file for a different workspace or model. Model access and a real interactive tool call have not been tested in this environment.

For a credential-free check of the CLI path, use a separate state file:

```sh
PI_PROTOTYPE_FAUX=1 node run.mjs /tmp /tmp/pi-demo/session.sqlite 'Hello'
```

## Cloudflare Durable Object local experiment

`cloudflare-local/` runs the actual Cloudflare Agents SDK `PiHarness` in a SQLite-backed Durable Object using Wrangler's local runtime and a scripted faux model and a simulated sandbox command. It is an isolated experiment; **do not deploy it**: it has no authentication or real sandbox access. It is not connected to the Vibe Kitchen application.

From the repository root, run `npm ci`; then:

```sh
cd experiments/pi-durable
npm ci
./cloudflare-local/smoke.sh
```

The test starts Wrangler bound to localhost and uses a temporary local persistence directory, which it removes afterwards. It checks a simulated tool call, a completed request, a full Wrangler restart, deduplication on retry, and separate Durable Object state per session; it uses no secrets, external model, container, or remote Cloudflare resources. Port 8794 must be free. `WRANGLER` may be set to a compatible Wrangler executable. This does not validate mid-tool interruption, real models or real sandbox execution, and is not an application integration. On restricted environments where Node cannot enumerate network interfaces, Wrangler may require a local-only workaround or a normal developer machine.

`agents` and Pi packages are pinned to the tested versions. Pi's persisted format can change across minor versions; test rollback and recovery before changing them.

The product-side `createSandboxCommandTool` adapter pins the target App server-side, caps output, and declares command execution unsafe to replay. It is not yet registered in the product: a complete integration needs a per-App durable backend, authenticated session transport, workspace provisioning and recovery, and model configuration. Tool commands and their output can contain secrets; sandbox isolation and credential scoping are required, not just output truncation.

## Experimental app-scoped turn transport

`POST /api/kitchen/{appId}/pi/turn` is a separate, authenticated transport for a future `PI_HARNESS` Durable Object namespace. It resolves access before looking up the object by the server-authorised App ID and requires a caller-supplied operation ID for retry deduplication. When the binding is absent it returns HTTP 503; it never silently uses the faux-model experiment. This route is not wired to the existing OpenCode session UI, has no production binding, and does not yet provide a selectable agent. The actual backend must keep its own event/session contract and reject reused operation IDs with different prompt contents; test real provider authentication, cancellation, recovery and tools before enabling it.

## Product harness foundation

`src/lib/server/pi/harness.ts` contains a PiHarness Durable Object that stores an App identity separately from OpenCode, uses Workers AI for a configured model, pins command execution to that App's sandbox binding, marks command execution unsafe to replay, and rejects an operation ID reused with a different prompt. The control-plane route authenticates and authorises the App first. A successful build of `prototypes/pi-harness-worker/wrangler.jsonc` with `wrangler deploy --dry-run` checks bundling only; it deliberately does not define `PI_SANDBOX` and serves no public API. The product config does **not** bind or export this object yet, the current UI is OpenCode-specific, and no Cloudflare sandbox RPC implementation is connected. The real model, live command execution, cancellation, recovery mid-tool, and multiplayer updates have not been tested; do not deploy or enable it as a selectable backend until those are implemented and verified. Workers AI and the Pi SDK can incur usage charges when enabled.

The experimental authenticated `GET /api/kitchen/{appId}/pi/session` retrieves Pi transcript entries, and `DELETE` on the same path with `operationId` requests cancellation. Both remain unavailable without the Pi binding. These endpoints have not been exercised against a real model; cancellation cannot undo shell command effects already performed. Browser streaming and the product UI are not yet connected.

Pi turn submission now resolves the authenticated app's settings and prepares its app-scoped Cloudflare workspace before calling the harness. It restores the saved source before starting a fresh workspace and fails when restoration fails. This requires the `PI_SANDBOX` binding to implement the workspace bridge's `needsProvisioning`, atomic `provision`, `start`, and `execute` methods. The bridge and binding must still be integrated and verified in a real container; this does not make the backend production-ready.
