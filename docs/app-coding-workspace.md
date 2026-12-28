# Per-App coding workspace switch

Each App has a **Coding workspace** setting in its sidebar. It controls both the disposable editor sandbox and the OpenCode coding agent as one unit: the agent cannot run without its sandbox. Migration `0013_app_sandbox_settings.sql` adds `apps.sandbox_enabled`; existing and new Apps default to **on**.

Only a Kitchen Head Chef can change the setting. The App page action records the change in `activity_events`.

## When the switch is off

- Opening the App does not call `/models` or create an OpenCode session.
- Chat, model selection, files, preview, App skills, source checkpoints, and legacy workspace deploy/undeploy controls are hidden.
- The server rejects direct requests to those sandbox/agent routes with HTTP 409, including prompt, event, model, interruption, and permission routes. Hiding browser controls is not the enforcement boundary.
- Git `clone`, `pull`, and `push`, plus Executive Chef sandbox bash, are also rejected.
- An already running turn is not interrupted. The switch blocks new requests; it is not a teardown operation.

The existing **Destroy sandbox** action remains available while off so an existing sandbox can be torn down explicitly. Turning the switch off does not delete a sandbox, source, a Git branch, or a deployed Worker. Turning it back on resumes the App's shared OpenCode conversation when one still exists.

## Deployment-only Apps

These controls do **not** depend on the coding workspace and remain available:

- Git repository metadata, GitHub connection, repository linking, and unlinking;
- App/Kitchen secret metadata and rotation;
- App storage and deployed-app access rules;
- exact-commit deployment through `POST /api/kitchen/[projectId]/deploy/commit`.

For example, an authenticated App member can deploy a full Git SHA without OpenCode or Daytona:

```http
POST /api/kitchen/{appId}/deploy/commit
Content-Type: application/json

{"commit":"0123456789abcdef0123456789abcdef01234567"}
```

The caller still needs App membership, authorized GitHub access to the linked repository, and the Kitchen deploy credentials. This switch does not bypass those checks. Head Chefs can issue separate App-scoped machine credentials for non-interactive agents; see [the machine deployment target](./machine-agent.md). See [the Worker contract](./worker-contract.md) for validation, build, secret, smoke-test, and metadata behavior.

Dashboard status reconciliation also skips disabled Apps, so a set of deployment-only Apps does not require a configured sandbox provider merely to render.
