# Git-backed Apps: implementation and rollout report

> **Current status, 2026-12-27:** the branch is published at `3215fd4`, PR #12
> is open and mergeable, and its CI check/build job is green. Local typecheck,
> 46 unit tests, production build, and Wrangler dry-run also pass. Production
> deployment is the current focus; live OpenCode/Daytona verification is deferred.
> Everything below is a point-in-time snapshot from 2026-12-26, retained as
> history; its publication-failure log has since been resolved.

Date: 2026-12-26
Local branch: `feat/git-repositories`
Implementation commit under review: `aeed800` (`Add Git-backed application repositories`)
Remote `main`: `93f7d57065cde6ebca30905eae811529ddf6040d`

## Executive summary

The Git-backed App increment is implemented and locally verified at the unit,
browser, build, and Wrangler dry-run levels. The intended architecture is in
place: GitHub is the canonical source/history, Vibe Kitchen's editor is
optional, R2 preserves uncommitted recovery checkpoints, and deployment targets
are controlled by the platform rather than repository configuration.

**The increment is not published or production-verified.** Repeated attempts to
push the branch failed during Git pack/API transport. No remote feature branch
or pull request exists. Production OAuth configuration, remote migration,
production deployment, live GitHub synchronization, and live Daytona
verification remain incomplete. Cloudflare workspace replacement is not
implemented.

The current blocker to opening a PR is GitHub write connectivity, not a failing
local test suite or a dirty worktree. The latest retry sequence was stopped by
the user; this report intentionally replaces further blind retries with an
explicit account of what remains.

## Target state versus actual state

| Area | Target state | Actual state |
|---|---|---|
| Local source control | Clean feature branch containing the reviewed increment | **Met.** `aeed800` exists locally on `feat/git-repositories`; worktree was clean before this report |
| Remote source control | Feature branch on GitHub with a PR into `main` | **Not met.** No remote feature branch or PR exists |
| Remote `main` | Unchanged until PR review/merge | **Met.** API confirms `main` remains `93f7d57` |
| Local control-plane schema | Migration `0012_git_repositories.sql` applied | **Met.** Wrangler reports no local migrations to apply |
| Local application startup | Vite serves the app with an explicit local sandbox provider | **Met.** `/` and `/signin` returned 200; `/home` returned the expected signed-out 307 |
| Type safety and build | Typecheck and production build pass | **Met.** Zero errors; 13 pre-existing Svelte warnings; build passes |
| Unit tests | Git/archive/recovery/deploy/provider tests pass | **Met.** 43/43 pass |
| Browser tests | Platform and Git metadata/UI tests pass | **Mostly met.** 7 pass and 1 intentionally skips because GitHub OAuth is configured locally and the test avoids real API mutations |
| Wrangler validation | Platform and generated-App deployment configurations accepted | **Met.** Both `wrangler deploy --dry-run` checks passed |
| Local GitHub OAuth | User can link GitHub and return through the callback | **Not verified.** Configuration is present locally, but no interactive OAuth round trip has been completed |
| Real repository workflow | Create/import, clone, external push, pull, workspace push | **Not verified against GitHub.** Implementation and mocks pass; no live repository vertical slice is recorded |
| Dirty/conflicting work | Local changes and moved remote heads are never silently overwritten | **Implemented and unit-tested, not live-verified.** Pull is replacement, not merge |
| Recovery | R2 checkpoints restore only at the same Git base; otherwise exact commit is restored | **Implemented and tested locally.** Real sandbox-loss recovery still needs verification |
| Local workspace replacement | Source replacement preserves working-directory inode and rolls back safely | **Implemented and exercised on real temporary directories** |
| Daytona workspace replacement | Same behavior in the production sandbox provider | **Implemented in code, not live-verified** |
| Cloudflare workspace replacement | Supported by the workspace bridge | **Not met.** The provider contract is extended, but a concrete bridge implementation is still required |
| Deployment target ownership | Repo cannot select another account, Worker, route, or D1 database | **Implemented with an allowlist and validated by dry-run, not by a real deploy** |
| Production OAuth | Separate production GitHub OAuth App and Worker secrets configured | **Not verified and likely still required.** Wrangler's earlier interactive auth failed; do not assume secrets exist |
| Production sandbox provider | Explicit working provider configured | **Not verified.** Use `daytona` for this increment, not `cloudflare` |
| Production migration/deploy | CI applies `0012` and deploys the Worker after PR merge | **Not started.** No PR/merge/deploy has occurred |
| Production live verification | OAuth, Git round trip, recovery, clean deploy, revision, and HTTP checks pass | **Not started** |

## Implemented increment

### Source and credential model

- Better Auth supports explicit GitHub account linking, with implicit linking
  disabled and OAuth tokens encrypted at rest.
- `git_connections` stores only the Better Auth account id and public GitHub
  username. OAuth tokens are not copied into that table.
- `app_repositories` stores repository/branch coordinates and base, remote, and
  deployed revisions.
- GitHub operations are server-mediated. Tokens do not enter sandbox
  environments, Git URLs, archives, prompts, SSE, or browser responses.
- The sandbox contains source files, not `.git` metadata or GitHub credentials.

Relevant files:

- `src/lib/server/auth.ts`
- `src/lib/server/git/server.ts`
- `src/lib/server/git/control-plane.ts`
- `migrations/0012_git_repositories.sql`

### Repository workflow

- Create a private-by-default GitHub repository or link `owner/repo@branch`.
- Clone only after explicit workspace-replacement confirmation.
- Pull only when the workspace is clean, or when a Head Chef explicitly
  confirms discarding local changes. **Pull replaces source; it does not merge.**
- Push by comparing source blobs against the recorded base tree, creating a
  commit with that base as parent, and advancing the branch with `force: false`.
- Detect moved remote heads and local metadata races instead of overwriting.
- Link/create/clone/unlink require Head Chef; App members can pull/push;
  dirty-discard requires Head Chef.

Relevant files:

- `src/lib/server/git/github.ts`
- `src/lib/server/git/sync.ts`
- `src/routes/api/kitchen/[projectId]/git/+server.ts`
- `src/lib/components/GitPanel.svelte`

### Recovery and workspace safety

- R2 remains the recovery mechanism for uncommitted source, not a Git backup.
- Checkpoints are tagged with the current Git base commit.
- A fresh sandbox restores an R2 checkpoint only when the base matches;
  otherwise it downloads the exact recorded commit through the server-side
  GitHub client.
- Checkpoint read failures do not silently become an empty workspace.
- Snapshot-only Apps retain the previous behavior.
- Snapshot/Git mode changes require a sandbox restart and surface
  `RESTART_REQUIRED` with a UI action.
- Local replacement is covered by real filesystem tests. Daytona implements
  the corresponding archive swap but needs a live test. The Cloudflare bridge
  still needs its replacement implementation.

Relevant files:

- `src/lib/server/git/restore.ts`
- `src/lib/server/git/workspace.ts`
- `src/lib/server/opencode/local-source.ts`
- `src/lib/server/sandbox-context.ts`
- `src/lib/server/opencode/sandbox.ts`
- `src/lib/server/opencode/cloudflare-provider.ts`

### Deployment boundary

- Git-backed deploys require a cloned, clean workspace at the recorded base
  commit and record the deployed revision after success.
- Deployment creates a generated `.wrangler.vibe.jsonc` using an allowlist of
  source/build fields rather than trusting all repository configuration.
- Worker name, workers.dev routing, and App-linked D1 binding come from the
  control plane. Repository-selected accounts, routes, triggers, and
  account-level bindings do not cross the deployment boundary.
- Generated deployment config is excluded from Git diffs and R2 checkpoints.
- Arbitrary build behavior in the credential-bearing sandbox remains a known
  risk; platform-mediated builds are still future hardening.

Relevant files:

- `src/lib/server/deployment-config.ts`
- `src/routes/api/kitchen/[projectId]/deploy/+server.ts`
- `docs/secrets-and-access.md`

## Verification evidence

The latest complete local preparation sequence ran:

```sh
npm ci
npx wrangler d1 migrations apply ivcp-control-plane --local
npm run check
npm run test:unit
npm test
npm run build
```

Results:

- `npm ci`: passed.
- Local migrations: none pending.
- Typecheck: 0 errors, 13 pre-existing warnings.
- Unit tests: 43/43 passed.
- Browser tests: 7 passed, 1 intentionally skipped. The skipped Git route test
  detects that GitHub OAuth is configured locally and avoids real API writes.
- Production build: passed.
- Platform Wrangler dry-run: passed with existing DB/R2/assets bindings.
- Generated-App Wrangler dry-run: passed with only the intended public variable.
- Worktree: clean after the implementation commit.

The logs continue to show local OpenCode `/api/model` 401 responses during
browser tests. They do not fail those tests, but they mean a working local
OpenCode conversation has not been demonstrated.

`npm audit` was reduced from the initial report to six remaining advisories:
2 low, 1 moderate, and 3 high. No critical advisories remain. The rest require
separately tested major SvelteKit and Daytona upgrades; they were not force-fixed.

## Publication failure log

No credentials or sensitive payloads are included below.

1. **Normal SSH push**
   - Remote reported `inflate: data stream error (incorrect data check)` and a
     bad object during `index-pack`.
   - No ref was created.

2. **Integrity check and repack**
   - `git fsck --full --no-dangling` reported no corruption.
   - `git repack -adf` completed, but the retry failed with
     `invalid distance too far back` during remote inflation.
   - No ref was created.

3. **Compression/delta-disabled push**
   - Push with core/pack compression and delta window disabled failed with
     another remote inflation error.
   - No ref was created.

4. **Authenticated HTTPS push**
   - Failed with LibreSSL `SSL_read ... bad record mac` and an unexpected
     disconnect.
   - No ref was created.

5. **GitHub commit lookup**
   - GitHub API returned no commit for `aeed800`, confirming the implementation
     commit had not arrived.
   - GitHub API could still read `main`, which remained `93f7d57`.

6. **Git Data API fallback through GitHub CLI**
   - Several blob uploads succeeded, followed by `EPIPE` and
     `tls: bad record MAC`.
   - Bounded retries did not complete the full file set.
   - The exact-SHA guard prevented any branch ref from being created.

7. **Git Data API fallback through Node HTTPS**
   - Failed with `fetch failed` / `other side closed` during upload.
   - No branch ref was created.

8. **Curl HTTP/1.1 check**
   - A single upload of the migration blob succeeded with HTTP 201, proving
     that this transport can work for that request.
   - The resumed full fallback then encountered more transport failures and was
     aborted by the user. It did not reach branch-ref creation.

The fallback was deliberately guarded: it preserved the exact tree, parent,
author, committer, timestamps, and message, and would create the branch only if
GitHub returned exactly `aeed800`. No mismatched or replacement commit was
accepted.

### Remote side effects from failed publication

- `origin/main` is unchanged.
- No `feat/git-repositories` ref exists remotely.
- No pull request exists.
- No production migration or deployment was triggered.
- Some unreferenced Git blob objects may have been uploaded during the API
  attempts. They are not attached to a branch and do not alter repository
  history or application state.
- No GitHub repository was created by the Vibe Kitchen feature during these
  attempts.

## Remaining plan to reach the target state

### 1. Restore reliable GitHub write connectivity

First retry from a stable network or a network without the interfering
proxy/VPN/filter. Do not disable TLS verification or weaken certificate checks.
Curl HTTP/1.1 succeeded for one upload, so it is a useful diagnostic, but a
normal push is preferable:

```sh
git status
git push -u origin feat/git-repositories
```

If the failure persists, capture a minimal reproduction on another network or
machine before further API work. The local repository has already passed
`git fsck`; repeatedly repacking is unlikely to address the observed TLS
failures.

Acceptance evidence: `git ls-remote --heads origin feat/git-repositories`
returns `aeed800`, and GitHub can read that commit through its API.

### 2. Open and review the PR

Open a PR from `feat/git-repositories` into `main` and wait for its check,
unit-test, and build jobs. Review the migration, archive limits, OAuth/token
boundary, deployment allowlist, and `docs/git-repositories.md`.

Do not merge solely because local tests pass: production OAuth and the live
vertical slice are still required for a production-ready claim.

### 3. Complete the local live smoke test

Using a new disposable private repository and test App:

1. Complete GitHub OAuth through the local callback.
2. Link/create the repository and confirm initial clone.
3. Push externally with normal Git; pull it into Vibe Kitchen.
4. Edit in Vibe Kitchen; push and verify the GitHub commit externally.
5. Confirm dirty pull is refused and stale push returns a conflict.
6. Save, restart/destroy the test sandbox, and verify recovery.
7. If testing deploy, use a separate non-production Cloudflare target and a
   clean pushed revision. Confirm the Worker URL, revision, and intended D1 DB.

A private repository does not make its deployed application private.

### 4. Configure production prerequisites

Create a separate production GitHub OAuth App:

- Homepage: `https://vibe.kitchen`
- Callback: `https://vibe.kitchen/api/auth/callback/github`

Configure the two Worker secret names interactively:

```sh
npx wrangler secret put GITHUB_CLIENT_ID
npx wrangler secret put GITHUB_CLIENT_SECRET
```

Do not copy values into source, command arguments, logs, or this report.

With working Wrangler authentication, run `npx wrangler secret list` and confirm
existing required auth, Resend, encryption, sandbox, model, and Cloudflare
names. Ensure `SANDBOX_PROVIDER=daytona`; do not select `cloudflare` for this
increment. Confirm the GitHub Actions Cloudflare secrets remain configured.

### 5. Merge through CI and verify production

After review, merge the PR. The existing workflow applies pending D1
migrations and deploys the Worker. Do not also apply the migration manually
unless CI is broken.

Then verify:

```sh
curl -I https://vibe.kitchen/
curl -I https://vibe.kitchen/signin
curl -I https://vibe.kitchen/home
npx wrangler d1 migrations list ivcp-control-plane --remote
```

Use a new test App/repository to verify OAuth, clone, external push, pull,
workspace push, sandbox recovery, clean deploy, and deployed revision. Check
live Daytona replacement and external OpenCode guidance loading. Restrict the
deployed test with App access rules when needed.

### 6. Follow-up beyond initial Git support

- Cloudflare workspace `replaceSourceFromArchive` implementation and live test.
- Diff/history UI, branch selection/creation, and PR creation.
- Selected-repository GitHub App installation tokens and narrower permissions.
- Revoked-token, protected-branch, conflict, and large-repository live tests.
- Merge/conflict workflow rather than replacement-only pull.
- Symlink, submodule, and Git LFS support decisions.
- Platform-mediated build/deploy execution and preview/prod separation.
- Separately tested SvelteKit and Daytona major upgrades for remaining audit
  advisories.
- Resolve local OpenCode 401 behavior before claiming the optional editor works
  end to end locally.

## Rollback and data-safety position

No production change has occurred, so no production rollback is currently
needed. If a later post-merge verification fails, stop the new Git flow and use
Cloudflare's normal Worker version rollback. The schema migration is additive;
do not delete its tables, existing databases, Apps, repositories, or snapshots
as part of a rollback.
