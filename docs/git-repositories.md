# Git-backed Apps

> **Rollout status, 2026-12-27:** the Git foundation and public Worker contract
> are deployed. Exact-commit deployment is implemented on
> `feat/implement-worker-contract` and passed an isolated live vertical slice;
> production rollout and the interactive GitHub OAuth flow are pending. See
> [the Worker contract](./worker-contract.md) for the new deployment API and
> [the rollout report](./git-repositories-rollout-report.md) for historical context.

Migration `0012_git_repositories.sql` is applied in production. Live GitHub
OAuth/repository and OpenCode/Daytona vertical slices have not been performed.

## Model

An App can link one GitHub repository branch. Git is the canonical source and history; Vibe Kitchen's sandbox/editor is optional.

- `app_repositories` stores owner, repository, branch, and base/remote/deployed commit metadata.
- `git_connections` caches only the Better Auth account id and public GitHub username.
- OAuth access/refresh tokens remain in Better Auth's `account` table with `account.encryptOAuthTokens: true`.
- GitHub API calls run in the control plane. Tokens never enter the sandbox environment, Git URLs, source archives, prompts, SSE, or browser responses.
- The sandbox contains source files, not `.git` metadata or credentials. Developers can separately clone/push the same GitHub repository using their normal tools.

`apps.git_branch` remains its legacy unique synthetic per-Kitchen value. `app_repositories.branch` is authoritative for Git-backed Apps, so unrelated repositories can both use `main`.

## Exact-commit deployment

`POST /api/kitchen/[projectId]/deploy/commit` accepts a full 40-character SHA and
deploys that exact tree without cloning into an editor workspace or provisioning
OpenCode/Daytona. It validates the [Worker contract](./worker-contract.md), uses
a fixed-step container, reconciles runtime secrets, smoke-tests the Worker, and
only then records `deployed_commit`. This is the preferred path for external
agents. The workspace workflow below remains for browser-based editing.

## Legacy editor workspace workflow

1. A user explicitly connects GitHub through Better Auth's `linkSocial` flow. GitHub is not an implicit sign-in/account-linking provider.
2. A Head Chef links `owner/repo@branch` or creates a new repository. New repositories are private by default and initialised with a README.
3. Initial clone requires explicit workspace-replacement confirmation. Linking metadata alone never changes source files.
4. Push exports the sandbox, compares it with the recorded base tree, creates changed blobs/tree/commit, and advances the branch with `force: false`. The expected remote head must match before and during this operation.
5. Pull checks for local changes first. A dirty workspace is refused unless a Head Chef explicitly confirms discard. **Pull replaces source with the remote snapshot; it does not merge conflicts.**
6. A successful clone/pull/push records the new base commit and attempts an R2 recovery checkpoint. A checkpoint failure is reported without pretending the Git operation failed.
7. Deploy requires a clean workspace at the recorded base commit and records that revision after success. Uncommitted files are not silently deployed as a Git revision.

Any App member can pull or push. Link/create/initial clone/unlink require Head Chef. Discarding dirty changes during pull also requires Head Chef.

## Recovery and workspace modes

- R2 checkpoints contain source files only and are tagged with the exact Git base commit in `apps.current_revision`.
- A fresh sandbox restores an R2 checkpoint only when its base commit matches. Otherwise it downloads the exact recorded Git commit through the server-side GitHub client.
- A failed checkpoint read is not converted into an empty workspace.
- Snapshot-only Apps retain the old R2-only behavior.
- Switching an awake sandbox between snapshot and Git modes returns `RESTART_REQUIRED`; the UI offers a restart with a best-effort checkpoint first.
- Platform OpenCode instructions/skills are outside the Git workspace, so they are not committed to the user's repository.
- Local and Daytona replacement preserves the project directory inode. Local replacement is covered by a real temporary-directory test. Daytona requires live verification.
- The Cloudflare workspace bridge accepts the new contract but needs a concrete `replaceSourceFromArchive` implementation and live verification.

## Deployment authority

Deploy/undeploy generates `.wrangler.vibe.jsonc` from the source `wrangler.jsonc`. It preserves application entrypoint, assets, compatibility, and build settings but overrides:

- Worker `name`, `workers_dev`/`preview_urls`, and the exact platform-assigned `<worker-name>.vibe.kitchen` custom domain;
- repository-selected routes and scheduled triggers;
- account-level bindings, including D1/R2/KV/Durable Objects/Queues/other services;
- the App's D1 binding with the control-plane-linked database.

The generated config is excluded from snapshots and Git diffs. This prevents repository source from selecting a different Worker, route, or database. Arbitrary project build commands still run in the sandbox with the existing deploy-credential risk documented in `secrets-and-access.md`; platform-mediated builds remain future hardening.

Public App URLs do not require Workers for Platforms, but use the shared-account custom-domain model and zone quota described in [the Worker contract](./worker-contract.md#deployment-url). The Kitchen deploy credential needs permission to attach hostnames in `vibe.kitchen` and **Access: Apps and Policies Write**; cross-account routing is not supported. Better Auth is the OIDC provider, registered by an Executive Chef with **Access: Identity Providers Write**. Access is configured before deployment for Kitchen members, organisation owners, and custom rules, with only `/health` public for smoke checks.

## Input limits and unsupported content

- Compressed archive: 16 MiB.
- Uncompressed archive: 48 MiB.
- Total source files: 32 MiB, 10,000 files.
- Single file: 8 MiB (the existing UI upload limit is separate).
- Recursive GitHub API response: 16 MiB; truncated trees are rejected.

Tar/PAX paths are canonicalised and checked for traversal, `.git` metadata, duplicates, sensitive `.env*`/`.dev.vars*` files, links, devices, and FIFOs. Symlinks and submodules fail explicitly. Git LFS objects are not expanded: pointer files remain text, so LFS-dependent applications need dedicated support before relying on this flow. Generated/dependency directories excluded by the sandbox exporter are ignored on both sides of a Git diff, so their absence cannot delete tracked remote files.

## GitHub OAuth setup

Create a GitHub OAuth App (or an equivalent OAuth-capable GitHub App configuration) with:

- Homepage URL: `https://vibe.kitchen`
- Authorization callback URL: `https://vibe.kitchen/api/auth/callback/github`
- Scope requested by Vibe Kitchen: `repo` (read/write private repositories)
- Local development callback: `http://localhost:5173/api/auth/callback/github` (or the actual Vite port)

Set the two Worker secret **names** (values must only be supplied through Wrangler's secure secret flow):

- `GITHUB_CLIENT_ID`
- `GITHUB_CLIENT_SECRET`

The existing Better Auth secret encrypts OAuth tokens at rest. Rotating it requires an OAuth-token migration/reconnection plan; this increment does not implement token migration. `repo` is broader than an installation-scoped GitHub App model. Selected-repository installation tokens, expiry/revocation handling tests, and narrower scopes are follow-up work.

## API

`GET /api/kitchen/[projectId]/git` returns only configuration, public connection metadata, and repository/revision state.

`POST /api/kitchen/[projectId]/git` accepts:

- `syncConnection`, `repositories`
- `link` with `owner`, `repo`, `branch`
- `create` with `name`, optional `description`, `private`
- `clone` with `replaceWorkspace: true`
- `pull`, optionally with `discardChanges: true`
- `push` with `message`
- `unlink` (keeps workspace/checkpoints and never deletes GitHub content)

Errors include structured codes such as `WORKSPACE_DIRTY`, `REMOTE_CHANGED`, `SYNC_REQUIRED`, `RESTART_REQUIRED`, and `UNAUTHORIZED`.

## Verification and remaining work

Local verification includes archive round trips, unsafe archive rejection, Git blob/tree diffs, exact-commit recovery selection, clean/dirty sync transitions, non-forced push mocks, deployment config generation, Cloudflare provider delegation, and real local-directory replacement. Browser tests cover the unconfigured status/UI path.

Before production rollout:

1. Review `migrations/0012_git_repositories.sql`; it is already applied locally only.
2. Configure the two GitHub OAuth Worker secrets through Wrangler.
3. Land the branch through PR and let CI apply migration `0012` and deploy.
4. In a non-production or deliberately selected test App, verify OAuth link, repository create/import, clone, dirty-pull refusal, clean pull, push, external clone/edit/push/pull, sandbox recovery, clean deploy, and deployed revision.
5. Verify Daytona archive replacement and OpenCode loading of external Git guidance. Verify Cloudflare only after its bridge implements replacement.
6. Add live tests for revoked OAuth access, protected branches, conflicts, large repositories, and checkpoint failure.

Follow-up: diff/history UI, PR creation, branch selection/creation UI, selected-repository GitHub App installation flow, richer merge/conflict handling, symlink/submodule support, and deployment history/rollback.
