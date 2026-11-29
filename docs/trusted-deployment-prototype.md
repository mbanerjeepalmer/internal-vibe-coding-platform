# Trusted deployment prototype

The deployment endpoint is deliberately disabled: running Wrangler in an agent-controlled workspace gives project code access to the Cloudflare API token. The prototype in `src/lib/server/trusted-worker-upload.ts` demonstrates a different boundary: a control-plane process uploads an already-built ES modules directly through Cloudflare's Workers API. The sandbox receives no deployment credentials. It only targets a separate `vibe-prototype-<app UUID>` Worker name, uses fixed metadata, and does not accept project-controlled Worker names or Wrangler configuration.

This module is available through the separate authenticated `POST /api/kitchen/{appId}/prototype-deploy` endpoint, with a JSON body containing either `moduleSource` or `{ "entrypoint": "index.js", "modules": { "index.js": "...", "lib/helper.js": "..." } }`. It is disabled unless `PROTOTYPE_DEPLOY_ENABLED=true`, is restricted to a Head Chef, and requires dedicated `PROTOTYPE_CLOUDFLARE_ACCOUNT_ID` and `PROTOTYPE_CLOUDFLARE_API_TOKEN` Worker secrets; it never falls back to ordinary platform or Kitchen deployment credentials. Configure those credentials for an isolated test account with restricted permissions. It accepts up to 64 already-built JavaScript ES modules totalling at most 1 MB and uploads it to a separate prototype Worker; It also accepts a bounded `assets` map keyed by absolute URL path, with `{ "contentBase64": "...", "contentType": "text/html" }` entries. Asset files are hashed and uploaded via a Cloudflare upload-session token, then attached as `env.ASSETS`; the Worker script must route requests to that binding. It does not build the project, apply migrations, or configure a public URL. An administrator can optionally assign an isolated prototype D1 database as described below. The regular deployment endpoint remains disabled. This endpoint **has not been tested against a live Cloudflare account**. Calling it makes a real Cloudflare API request and may create or replace the app’s prototype Worker. The mock tests can be run with `node --test tests/unit/trusted-worker-upload.test.mjs` on Node 24. A successful mock does not verify Cloudflare account behavior.

Before enabling a product deployment path:

1. Authenticate and authorize the app and deployment target in the control plane; establish project ownership and avoid overwriting existing Workers.
2. Build and collect a bounded artifact in an isolated, credential-free environment, then validate it and transfer it to the uploader. Treat build output and metadata as untrusted.
3. Support static assets, D1 bindings, migrations, app secrets, routes, version history and meaningful URLs without accepting arbitrary account resources or exposing broad deployment credentials to project code. Maintain data and existing bindings explicitly. Avoid claiming atomicity across migration and upload.
4. Use narrowly scoped Cloudflare credentials, audit events without secret values, and test failures, cancellation, retries and authorization across apps.
5. Run end-to-end tests in a dedicated Cloudflare test account against non-production resources. Confirm cleanup, bindings, rollback and quotas before connecting the UI.

For now use a separately managed trusted CI/CD workflow to deploy. Do not enable the old sandbox-based deployment methods: hiding an environment variable from the agent does not protect it when the deployment process runs attacker-controlled code.

Static-asset upload has only been exercised with mocked Cloudflare responses, not a real account. Asset input is capped at 64 files and 750 KB decoded; the complete endpoint request remains capped at 1.1 MB. It uses fixed platform-provided metadata rather than project-provided Wrangler configuration.

The optional platform-only `PROTOTYPE_D1_APP_DATABASES` configuration maps App UUIDs to pre-created D1 UUIDs in the **isolated prototype account**. The uploader attaches the matched database as `env.DB`; artifact JSON cannot choose resource IDs or binding metadata. Duplicate database assignments are rejected. This is an administrative allowlist, not proof that an ID is safe: the administrator must verify every database belongs to the isolated account and contains no production data. Migrations are not applied by this endpoint. Removing a mapping removes the DB binding on the next upload; the database is not deleted.

## Package and upload a prototype artifact

The platform still does not run a build or extract build output from the sandbox. In a disposable build environment, first build the project with **no deployment credentials present**, then package the already-built JavaScript ES modules (and optional static files):

```sh
node scripts/package-prototype-artifact.mjs MODULE_DIR ENTRYPOINT OUTPUT.json [ASSET_DIR]
```

For example, `node scripts/package-prototype-artifact.mjs ./dist/server index.js ./prototype-artifact.json ./dist/client`. The entrypoint is relative to `MODULE_DIR`. These paths are examples; a project's actual build output may differ. The packager rejects symlinks, enforces the prototype's bounds and creates the output exclusively with owner-only permissions. It does not execute the build or know which generated files belong to the Worker. Never include secrets or private data in static assets.

When prototype deployment is explicitly enabled and its **isolated-account** credentials are configured, Head Chefs can choose the JSON artifact in the App panel and upload it. This replaces only the prototype Worker identified by the app ID. The upload does not attach a route or enable access control for the Worker, apply migrations or preserve production bindings. Static files, Worker code and any pre-assigned prototype D1 contents must be treated as exposed to anyone who can reach the deployed prototype. Do not enable this against production resources. The prototype UI and API are unavailable unless the opt-in and credentials are set.

`planPrototypeMigrations` is a read-only planning helper: it hashes bounded, ordered SQL files and rejects missing, changed or reordered applied history. It is not connected to upload and does not execute or validate SQL, acquire a lock, or make any claim about atomicity. The applied-record input must itself come from an authenticated, trusted source before an executor can use it. A future migration executor must isolate the prototype account, serialize writers, handle interrupted/ambiguous outcomes, and be exercised against a real test database before it can be enabled.
