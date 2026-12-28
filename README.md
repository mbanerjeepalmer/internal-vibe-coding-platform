# Vibe Kitchen

An authenticated SvelteKit control plane for building and deploying Cloudflare Workers applications. Kitchens contain Apps; each App can use an OpenCode sandbox, preview, persistent D1 storage, R2 recovery checkpoints, and a GitHub repository with an optional editing interface.

## Development

```sh
npm ci
npx wrangler d1 migrations apply ivcp-control-plane --local
npm run dev
```

Secrets belong in `.dev.vars` locally and in Worker secrets in production. Do not commit them or print their values. See `AGENTS.md` for production bindings, deployment guardrails, and CI/CD behavior.

## Verification

```sh
npm run check
npm run test:unit
npm run test:starter
npm test
npm run build
```

`npm test` starts the Vite development runtime with `SANDBOX_PROVIDER=local`, installs no cloud resources, and uses a fixture identity in the local D1 database. Install its browser once with `npx playwright install chromium`.

## Source and deployment

- `docs/worker-contract.md` and `starter/`: the portable Cloudflare Worker contract and canonical external-agent template. The same document is served publicly at `/contract.md`. Exact deployment uses `POST /api/kitchen/[projectId]/deploy/commit` with a full commit SHA.
- `docs/worker-contract-handover.md`: current implementation state, live verification evidence, preview resources, and remaining work.
- `docs/git-repositories.md`: GitHub OAuth setup, clone/pull/push semantics, commit-tagged recovery, deployment authority, limits, and rollout checklist.
- `docs/app-coding-workspace.md`: the per-App sandbox/OpenCode switch and deployment-only App behavior.
- `docs/machine-agent.md`: App-scoped machine credentials, the `vk` CLI, deployment attempts, idempotency, leases, and rollback semantics. Install with `npm install --global ./cli`.
- `docs/secrets-and-access.md`: authentication, roles, secret boundaries, and remaining hardening.
- `docs/next-phase-status.md`: current increment and earlier platform baseline.
- `AGENTS.md`: build/deploy runbook and project-specific agent instructions.

Pushes to `main` run checks and deploy production through `.github/workflows/ci.yml`. Use a branch/PR for changes; do not deploy an unverified build.
