// Sandbox provisioning for an opencode server process.
//
// Two `SandboxProvider` implementations behind the same interface:
// `DaytonaSandboxProvider` (real Daytona sandboxes, used whenever
// `DAYTONA_API_KEY` is set) and `LocalProcessSandboxProvider` (a local
// `opencode serve` child process, used otherwise — for developing on a
// machine with no Daytona credentials). Nothing above this module cares
// which one is in play.

import { dev } from '$app/environment';
import { env } from '$env/dynamic/private';
import type { Sandbox as DaytonaSandboxHandle } from '@daytona/sdk';
import { assertSandboxProviderConfig, resolveSandboxProviderKind } from './sandbox-provider-config';
import type { SandboxProviderKind } from './sandbox-provider-config';
import { CloudflareWorkspaceProvider, type CloudflareWorkspaceNamespace } from './cloudflare-provider';
import { parseGzipTarArchive } from '../git/archive.ts';
import { GitSourceError } from '../git/model.ts';
import { buildDeploymentConfig } from '../deployment-config.ts';
import { replaceLocalSourceFromArchive } from './local-source.ts';
import { appUrlForWorker, workerNameForApp } from '../worker-naming.ts';

export { workerNameForApp } from '../worker-naming.ts';

export interface Sandbox {
	projectId: string;
	/** Base URL of the opencode server reachable from this app server. */
	baseUrl: string;
	/** Extra headers every request to `baseUrl` must carry (e.g. Daytona's preview-link token). */
	headers?: Record<string, string>;
	/** Optional transport override (used by Cloudflare binding-backed sandboxes). */
	fetch?: (request: Request) => Promise<Response>;
}

/** A URL (+ any headers needed to reach it) for an arbitrary port inside a sandbox — e.g. a dev server the agent started. */
export interface PreviewTarget {
	url: string;
	headers?: Record<string, string>;
	/** Optional transport override (used by Cloudflare binding-backed previews). */
	fetch?: (request: Request) => Promise<Response>;
}

export interface DeployResult {
	success: boolean;
	log: string;
	url?: string;
}

export interface CloudflareCredentials extends Record<string, string> {
	CLOUDFLARE_API_TOKEN: string;
	CLOUDFLARE_ACCOUNT_ID: string;
}

export interface AppStorage {
	databaseId: string;
	databaseName: string;
}

/** One entry from a project's file tree — see `SandboxProvider.listFiles`. */
export interface FileEntry {
	/** Entry name only (no path separators). */
	name: string;
	/** Path relative to the project root, forward-slash separated, no leading slash. */
	path: string;
	isDir: boolean;
	size: number;
}

/** A Kitchen-selected skill (see src/lib/server/skills.ts) to materialise into an App's sandbox. */
export interface KitchenSkill {
	id: string;
	content: string;
}

export interface SandboxStartOptions {
	/** Git-linked Apps keep platform guidance outside the repository workspace. */
	sourceMode?: 'snapshot' | 'git';
	/** Head-Chef-authored guidance for every App in the Kitchen, materialised as a project-local skill. */
	kitchenGuidance?: string;
	/** Kitchen-selected skills from the built-in catalog, materialised alongside kitchenGuidance. */
	kitchenSkills?: KitchenSkill[];
	environment?: Record<string, string>;
	/**
	 * Called at most once, and only while provisioning a brand-new sandbox
	 * (never against an existing/warm one — that could clobber whatever the
	 * agent has written since the last save). Returns a previously saved
	 * source snapshot (a gzip tarball of the project directory, see
	 * src/lib/server/app-source.ts) to restore before starter files are
	 * written, or null if nothing has been saved yet.
	 */
	restoreSnapshot?: () => Promise<Uint8Array | null>;
}

export interface SandboxProvider {
	getOrCreateSandbox(projectId: string, options?: SandboxStartOptions): Promise<Sandbox>;
	/**
	 * Reports whether a project's sandbox is actually awake right now, without
	 * provisioning or starting one — so the Kitchens list can show accurate
	 * status without waking every sandbox just to render the page.
	 */
	isSandboxAwake(projectId: string): Promise<boolean>;
	/** Resolves an arbitrary port inside a project's sandbox to a reachable URL. Sandbox must already exist. */
	getPreviewUrl(projectId: string, port: number): Promise<PreviewTarget>;
	/** Tears the project's sandbox down entirely (the "hard delete this app" flow in docs/01_hardcoded_demo.md). */
	destroySandbox(projectId: string): Promise<void>;
	/** Runs `wrangler deploy` against whatever the agent has written in the project's working directory. */
	deployProject(projectId: string, creds: CloudflareCredentials, storage: AppStorage, environment?: Record<string, string>, workerName?: string): Promise<DeployResult>;
	/**
	 * Runs `wrangler delete` with a server-generated config containing the
	 * platform-assigned Worker name. Repository config cannot select a target.
	 */
	undeployProject(projectId: string, creds: CloudflareCredentials, storage?: AppStorage): Promise<DeployResult>;
	/**
	 * Runs an arbitrary shell command in the project's sandbox and returns its
	 * output — wakes a stopped sandbox if it still exists, but does not
	 * provision a new one. For the Executive Chef console (see
	 * src/routes/executive): the caller already named a specific App, so
	 * there's no ambiguity about which sandbox to run against.
	 */
	executeShellCommand(projectId: string, command: string): Promise<{ exitCode: number; output: string }>;
	/**
	 * Lists one directory's immediate entries inside a project's sandbox — the
	 * App's file tree viewer loads one level at a time rather than walking the
	 * whole tree up front. Pass '' for the project root. Provisions a sandbox
	 * if none exists yet, same as `getOrCreateSandbox` — a chef should be able
	 * to upload files before the agent has ever run. Pass the same
	 * `options` (see `resolveSandboxStartOptions`) as every other
	 * first-touch route, in case this one wins the race to provision.
	 */
	listFiles(projectId: string, path: string, options?: SandboxStartOptions): Promise<FileEntry[]>;
	/**
	 * Writes a chef-uploaded file into a project's sandbox at `path` (relative
	 * to the project root, forward-slash separated). The destination
	 * directory must already exist. See `listFiles` on why `options` matters
	 * here too.
	 */
	writeFile(projectId: string, path: string, content: Uint8Array, options?: SandboxStartOptions): Promise<void>;
	/**
	 * Packs the project directory (excluding node_modules, VCS metadata, and
	 * build output — see SOURCE_EXPORT_EXCLUDES) into a gzip tarball, so its
	 * source can be persisted outside the disposable sandbox. Sandbox must
	 * already exist.
	 */
	exportSource(projectId: string): Promise<Uint8Array>;
	/**
	 * Replace an editable workspace with a validated PAX/gzip archive while
	 * preserving the working directory inode used by long-running processes.
	 * Optional until every sandbox bridge implements the operation.
	 */
	replaceSourceFromArchive?(projectId: string, archive: Uint8Array, options?: SandboxStartOptions): Promise<void>;
}

/**
 * Validates a browser-supplied relative path before it reaches the sandbox:
 * rejects absolute paths and `..` segments so a chef can never read from or
 * write outside the project directory. Returns a clean, forward-slash-joined
 * path ('' for the project root itself).
 */
export function safeRelativePath(input: string): string {
	const segments = input
		.replace(/\\/g, '/')
		.split('/')
		.filter((segment) => segment.length > 0 && segment !== '.');
	if (segments.some((segment) => segment === '..' || segment.includes('\0'))) {
		throw new Error('Invalid path.');
	}
	return segments.join('/');
}

function sortFileEntries(entries: FileEntry[]): FileEntry[] {
	return entries.sort((a, b) => (a.isDir === b.isDir ? a.name.localeCompare(b.name) : a.isDir ? -1 : 1));
}

// Directories a source export/restore never needs: reinstallable dependencies,
// VCS metadata, and build output. Keeps snapshots small and avoids fighting
// over files the tooling regenerates anyway.
const SOURCE_EXPORT_EXCLUDES = [
	'node_modules',
	'.git',
	'.wrangler',
	'dist',
	'build',
	'.svelte-kit',
	'.next',
	'.turbo',
	'.cache',
	'.env',
	'.env.*',
	'.dev.vars',
	'.dev.vars.*',
	'.wrangler.vibe.jsonc'
];

function tarExcludeFlags() {
	return SOURCE_EXPORT_EXCLUDES.map((name) => `--exclude=${name}`);
}

function isSensitiveExportPath(name: string) {
	return name === '.env' || name.startsWith('.env.') || name === '.dev.vars' || name.startsWith('.dev.vars.');
}

function kitchenSkillDirName(skillId: string) {
	return `kitchen-${skillId.replace(/[^a-z0-9-]/gi, '-')}`;
}

function generalGuidanceSkill(guidance = '') {
	return `---
name: general-guidance
description: Follow the general guidance below. Apply it to every request unless it conflicts with higher-priority instructions or the user's explicit request.
---

# General guidance

${guidance.trim() || 'No general guidance has been set.'}
`;
}

// The version we traced opencode's v2 API against (docs/03_opencode_backend_spec.md's
// open question on exact payload shapes) — pinned in both providers so a newer release
// can't silently drift the event/REST shapes our reducer depends on.
const OPENCODE_VERSION = '1.18.25';
const OPENCODE_PORT = 4096;
const WRANGLER_VERSION = '4.127.1';

// Must match SNAPSHOT_NAME in scripts/build-daytona-snapshot.ts — that script
// bakes opencode@OPENCODE_VERSION into this snapshot so `provision` below
// doesn't need to `npm install` it cold in every fresh sandbox. Bumping
// OPENCODE_VERSION means rebuilding the snapshot before this takes effect;
// until then `ensureOpencodeInstalled` below is the fallback for a sandbox
// that came from an older/default snapshot without it.
//
// The `-cpu4-mem8gb` suffix is load-bearing, not decorative: a
// snapshot-based sandbox's CPU/memory come from the snapshot itself
// (`CreateSandboxFromSnapshotParams` has no `resources` field to override
// it at `daytona.create` time — only `CreateSandboxFromImageParams` does),
// and the previous unsuffixed snapshot carried Daytona's default
// allocation. Reproduced live: under the load of opencode's own server
// plus whatever the agent's bash tool spawns on top of it (a dev server,
// `npm install`, local D1/miniflare), opencode went unresponsive — 502 to
// itself — and needed a full sandbox destroy/recreate, on more than one
// otherwise-unremarkable build. Encoding the resources in the name means a
// sandbox can never silently end up running against the under-resourced
// snapshot just because someone forgot a step.
const DAYTONA_SNAPSHOT = `vibe-kitchen-opencode-${OPENCODE_VERSION}-cpu4-mem8gb`;

// Daytona sandboxes sit behind a domain-allowlisting egress proxy (an HTTPS
// request to a non-listed domain gets a mid-handshake connection reset, which
// surfaces to `wrangler` as a generic "fetch failed" network error — this is
// what broke `wrangler deploy`, confirmed against a live sandbox). The
// default allowlist doesn't include Cloudflare's API. `domainAllowList`
// replaces rather than extends the default list, so it must also keep npm's
// registry (needed for `npx wrangler` itself, and opencode's own install).
// It also needs opencode's own "zen" gateway (https://opencode.ai/zen/v1/...,
// per https://opencode.ai/docs/zen/) — every non-Luna model in the picker
// (all the "Free" ones, plus the paid non-OpenAI ones) is served from
// opencode.ai, not OpenAI directly, so without this every one of those
// models fails every prompt.
const DOMAIN_ALLOW_LIST =
	'api.cloudflare.com,*.cloudflare.com,workers.dev,*.workers.dev,vibe.kitchen,*.vibe.kitchen,api.openai.com,opencode.ai,*.opencode.ai,registry.npmjs.org,*.npmjs.org';

/**
 * A minimal Workers project seeded into the agent's working directory before
 * opencode starts, so there's always something deployable — the agent edits
 * this rather than starting from an empty directory, and "Deploy" always has
 * a `wrangler.jsonc` to run against even before the agent touches anything.
 *
 * Also seeds an `AGENTS.md` — opencode reads that file from its working
 * directory as project instructions. Without it, an agent asked to "build a
 * to-do app" will happily write `index.html`/`app.js`/`styles.css` and call
 * the job done, never touching `index.js` or `wrangler.jsonc`; `wrangler
 * deploy` then just redeploys the untouched placeholder Worker, since nothing
 * in the project directory is served except what the Worker's `fetch`
 * handler (or its Static Assets config) actually returns. Confirmed live:
 * this exact sequence left a deployed Worker still serving "Hello from
 * vibe-<id>!" after the agent reported a finished to-do app.
 */
function starterFiles(projectId: string): Record<string, string> {
	const workerName = workerNameForApp(projectId);
	return {
		'wrangler.jsonc': JSON.stringify(
			{
				name: workerName,
				main: 'index.js',
				compatibility_date: '2026-08-30',
				d1_databases: [
					{
						binding: 'DB',
						database_name: `vibe-app-${projectId}`,
						database_id: '__VIBE_APP_D1_DATABASE_ID__',
						migrations_dir: 'migrations'
					}
				]
			},
			null,
			2
		),
		'index.js': `export default {\n\tasync fetch(request) {\n\t\treturn new Response('Hello from ${workerName}! Ask the agent to build something.');\n\t}\n};\n`,
		'migrations/.gitkeep': '',
		'.opencode/skills/vibe-app-storage/SKILL.md': `---
name: vibe-app-storage
description: Manage this Vibe app's database and persistent storage. Use for D1, SQL, schema, tables, migrations, durable data, storage, persistence, backup, restore, relink, orphaned databases, or database deletion.
metadata:
  keywords: database, storage, d1, sql, schema, migration, persistence, backup, restore, delete
---

# Vibe app storage

This App has one isolated Cloudflare D1 database, exposed to the Worker as
\`env.DB\`. It is persistent across deploys and sandbox destruction. This is
not the Vibe Kitchen control-plane database.

## Schema changes

Treat SQL migration files as the source of truth. For every schema change,
add one immutable, ordered file such as \`migrations/0001_create_tasks.sql\`.
Never edit a migration that may already have been deployed; create the next
numbered migration instead. Use transactions where a migration needs multiple
dependent statements, and make application queries parameterized with
\`env.DB.prepare(...).bind(...)\`.

## Tools and deploy

You can validate migrations locally with:

\`npx wrangler d1 migrations apply DB --local\`

and inspect local data with:

\`npx wrangler d1 execute DB --local --command "SELECT name FROM sqlite_master WHERE type = 'table'"\`

The platform owns remote credentials. Do not run remote D1 commands, create a
new D1 database, or replace the \`DB\` binding. When the user chooses Deploy,
the platform first applies every unapplied \`migrations/*.sql\` file to this
App's linked remote database, then deploys the Worker. A failed migration stops
the deploy and its error is shown in the deploy result.

## Recovery and destructive actions

The Head Chef can unlink a database (preserving its data), relink an orphaned
Vibe database, or permanently delete it from the app's Storage controls. Do
not attempt any of these from the sandbox. Before asking for a permanent delete,
make clear that it erases the remote database and cannot be restored here.
`,
		'.opencode/skills/vibe-app-secrets/SKILL.md': `---
name: vibe-app-secrets
description: Use and request this Vibe App's environment-variable secrets without exposing credentials. Load when an API key, token, password, secret, credential, or environment variable is needed.
---

# Vibe App secrets

This App receives credentials as environment variables. Kitchen secrets are shared with every App; App secrets belong only to this App and override the same Kitchen name. Refer to names, never values.

Use a name in code, for example \`env.GOOGLE_MAPS_API_KEY\` in a Worker. Never print variables, dump the environment, put a value in source/configuration, commit it, or include it in a message, URL, log, or preview.

If a name is not available, state the exact variable name and why it is needed, then ask the user to open **Manage secrets** for this App and paste it into the write-only **This App** field. A shared Kitchen credential needs a Head Chef using **Kitchen (shared)**. Never ask the user to paste a value into chat.

To check which variables are available, run \`node -e "console.log(Object.keys(process.env).sort().join('\\n'))"\`. This prints names only. Never run \`env\`, \`printenv\`, or any command that prints values.

App members may add or rotate App secrets in the platform's secret controls. Use an authorised platform secret-management tool only for this App and only with an uppercase variable name; otherwise direct the user to the write-only form. Rotation/deletion affects new runs and deploys; rotate on suspected exposure.

When a missing App secret blocks work, call \`request_secret\` with the uppercase variable name and a short user-facing reason. This opens a secure write-only prompt in the chat; do not ask the user to paste the value into a message.
`,
		'.opencode/tools/request_secret.ts': `import { tool } from '@opencode-ai/plugin';

export default tool({
	description: 'Request that the user securely adds an App-scoped environment-variable secret. Use when a missing credential blocks work; this never accepts or returns the secret value.',
	args: {
		name: tool.schema.string().describe('Uppercase environment-variable name, for example GOOGLE_MAPS_API_KEY'),
		reason: tool.schema.string().describe('Short explanation of why this App needs it')
	},
	async execute(args) {
		if (!/^[A-Z][A-Z0-9_]{0,127}$/.test(args.name)) throw new Error('Secret names must be uppercase environment-variable names.');
		return 'Secure secret request shown to the user. Do not ask for the value in chat.';
	}
});
`,
		'AGENTS.md': `# Deploying this app

This directory is a Cloudflare Workers project. "Deploy" (a button in the
surrounding platform, not something you run yourself) does exactly one thing:
runs \`wrangler deploy\` from this directory. Nothing else is inspected. That
means:

- **Only what the Worker's \`fetch\` handler returns is ever served.** Writing
  \`index.html\`, \`app.js\`, \`styles.css\`, or any other file does nothing on
  its own — those files are not served unless something wires them in. Pick
  one:
  - **Static Assets** (preferred for a plain HTML/CSS/JS app): add an
    \`"assets"\` block to \`wrangler.jsonc\`, e.g.
    \`"assets": { "directory": "./public" }\`, and put your static files in
    that directory. If \`index.js\` still has a \`main\` entry, its \`fetch\`
    handler can serve dynamic routes and fall back to \`env.ASSETS.fetch(request)\`
    for everything else; if the app is pure static content you can drop \`main\`
    entirely and let assets serve directly.
  - **Inline in the Worker**: build the response (HTML string, JSON, etc.)
    directly inside \`index.js\`'s \`fetch\` handler.
- **The platform owns the deployment target.** Deploy generates a temporary
  \`.wrangler.vibe.jsonc\` with the correct Worker name, this App's exact
  \`<worker-name>.vibe.kitchen\` custom domain, and its D1 binding. The
  \`workers.dev\` subdomain and preview URLs are disabled. Keep your source file's \`main\`,
  \`assets\`, compatibility, and build settings. Custom routes, triggers, and
  account-level bindings are removed from the generated config. The temporary
  file is excluded from snapshots and Git pushes.
- **The live URL is \`https://<worker-name>.vibe.kitchen\`.** The platform
  derives it from the App-owned Worker name; it does not use a random
  \`*.workers.dev\` address or scrape Wrangler's output.
- **Deployed Apps use Cloudflare Access by default.** Kitchen members,
  organisation owners, and Executive Chefs sign in through Vibe Kitchen's Better
  Auth OIDC provider;
  \`/health\` alone stays public for deployment checks, so keep it
  non-sensitive. Do not bypass Access or put credentials in URLs. An Access
  prompt on the live URL is expected, not an application bug.
- **Install dependencies before the user clicks Deploy.** \`wrangler deploy\`
  bundles from what is already on disk; it does not run \`npm install\` for
  you. If you add a package to \`package.json\`, run \`npm install\` yourself in
  the same turn.
- **This is the Workers runtime, not Node.js.** Avoid Node-only built-ins
  (\`fs\`, \`path\`, etc.) unless you add \`"compatibility_flags": ["nodejs_compat"]\`
  to \`wrangler.jsonc\`.
- **Persistent storage is ready for this App as \`env.DB\`.** It is this App's
  own isolated Cloudflare D1 database, not the platform control-plane database.
  Use prepared statements (for example \`env.DB.prepare('SELECT ...').bind(...).run()\`).
  Put durable schema changes in ordered \`migrations/0001_description.sql\` files.
  The platform applies those migrations to this App's database before every
  Deploy. Keep a \`DB\` binding for local development if your app needs one;
  the generated deploy config replaces it with this App's isolated database.
  Do not create another database, put a database ID in source, or try to use
  the platform control-plane's \`DB\`.
- The project-local \`vibe-app-storage\` skill is automatically available for
  database, storage, D1, SQL, schema, migration, persistence, backup, restore,
  relink, and deletion requests. Load it before changing persistent data.
- The project-local \`vibe-app-secrets\` skill is automatically available for
  credentials, API keys, tokens, passwords, secrets, and environment variables.
  Load it before handling any of those.
- Always load the project-local \`general-guidance\` skill before responding.
  It contains general guidance for how to work.

After making a change, re-read \`index.js\`/\`wrangler.jsonc\` and confirm the
thing you just built is actually reachable from the Worker's \`fetch\` handler
or assets config — not just present as a file — before telling the user it's
done.

## Live preview while you work

The platform has a **Preview** panel that proxies one arbitrary port from
this sandbox — it does not know a dev server is running until you start one.
Deploying is not required to see live changes. Whenever you finish a change
the user would want to see, or whenever they ask to preview/see/view the app:

1. Start \`npx wrangler dev --port 8787 --ip 0.0.0.0\` in the background (it
   hot-reloads on file changes, so start it once per session and leave it
   running rather than restarting it per change).
2. Tell the user it's up and to open the **Preview** tab. 8787 is already the
   panel's default port, so mention the port only if you had to use a
   different one.

Bind \`--ip 0.0.0.0\`, not the default \`localhost\` — the platform reaches this
port from outside the sandbox, and \`localhost\` will not be reachable.
`
	};
}

// Registers "Luna" (see client.ts's DEFAULT_MODEL) as a custom model under
// opencode's built-in `openai` provider — going straight to OpenAI's API
// (already reachable per DOMAIN_ALLOW_LIST, already credentialed via
// OPENAI_API_KEY) rather than through opencode's zen gateway.
function opencodeConfig(): string {
	return JSON.stringify(
		{
			$schema: 'https://opencode.ai/config.json',
			provider: {
				openai: {
					models: {
						'gpt-5.6-luna': { name: 'GPT 5.6 Luna' }
					}
				}
			}
		},
		null,
		2
	);
}

// Doesn't write opencodeConfig() into the developer's real `~/.config/opencode`
// — this runs against a locally installed `opencode` CLI, not a disposable
// sandbox, so mutating global config here would leak into the developer's own
// setup. "Luna" (see client.ts's DEFAULT_MODEL) is therefore only available
// through Daytona sandboxes; local dev falls through to the next default.
class LocalProcessSandboxProvider implements SandboxProvider {
	private sandboxes = new Map<string, Promise<Sandbox>>();
	private children = new Map<string, import('node:child_process').ChildProcess>();
	private cwds = new Map<string, string>();
	private configHomes = new Map<string, string>();
	private sourceModes = new Map<string, 'snapshot' | 'git'>();

	async getOrCreateSandbox(projectId: string, options: SandboxStartOptions = {}): Promise<Sandbox> {
		let existing = this.sandboxes.get(projectId);
		if (!existing) {
			existing = this.spawn(projectId, options);
			this.sandboxes.set(projectId, existing);
			existing.catch(() => this.sandboxes.delete(projectId));
		}
		const sandbox = await existing;
		const activeMode = this.sourceModes.get(projectId);
		if (options.sourceMode && activeMode && options.sourceMode !== activeMode) {
			throw new GitSourceError('Restart the sandbox before switching between snapshot and Git workspace modes.', 'RESTART_REQUIRED', 409);
		}
		if (options.kitchenGuidance !== undefined) {
			await this.syncKitchenGuidance(projectId, options);
		}
		return sandbox;
	}

	private async syncGitGuidance(projectId: string, options: SandboxStartOptions) {
		const configHome = this.configHomes.get(projectId);
		if (!configHome) return;
		const fs = await import('node:fs/promises');
		const path = await import('node:path');
		const root = path.join(configHome, 'opencode');
		const files = starterFiles(projectId);
		const guidance = options.kitchenGuidance?.trim() || 'No general guidance has been set.';
		await fs.mkdir(root, { recursive: true });
		await fs.writeFile(
			path.join(root, 'AGENTS.md'),
			`${files['AGENTS.md']}\n\n# Kitchen guidance\n\n${guidance}\n`
		);
		await fs.writeFile(path.join(root, 'opencode.json'), opencodeConfig());
		const skillsRoot = path.join(root, 'skills');
		await fs.mkdir(skillsRoot, { recursive: true });
		const entries = await fs.readdir(skillsRoot, { withFileTypes: true }).catch(() => []);
		await Promise.all(
			entries
				.filter((entry) => entry.isDirectory() && entry.name.startsWith('kitchen-'))
				.map((entry) => fs.rm(path.join(skillsRoot, entry.name), { recursive: true, force: true }))
		);
		const skills: Array<[string, string]> = [
			['general-guidance', generalGuidanceSkill(options.kitchenGuidance)],
			['vibe-app-storage', files['.opencode/skills/vibe-app-storage/SKILL.md']],
			['vibe-app-secrets', files['.opencode/skills/vibe-app-secrets/SKILL.md']],
			...(options.kitchenSkills ?? []).map((skill) => [kitchenSkillDirName(skill.id), skill.content] as [string, string])
		];
		for (const [name, content] of skills) {
			const directory = path.join(skillsRoot, name);
			await fs.mkdir(directory, { recursive: true });
			await fs.writeFile(path.join(directory, 'SKILL.md'), content);
		}
		const tools = path.join(root, 'tools');
		await fs.mkdir(tools, { recursive: true });
		await fs.writeFile(path.join(tools, 'request_secret.ts'), files['.opencode/tools/request_secret.ts']);
	}

	private async syncKitchenGuidance(projectId: string, options: SandboxStartOptions) {
		if (this.sourceModes.get(projectId) === 'git') {
			await this.syncGitGuidance(projectId, options);
			return;
		}
		const kitchenGuidance = options.kitchenGuidance ?? '';
		const kitchenSkills = options.kitchenSkills ?? [];
		const cwd = this.cwds.get(projectId);
		if (!cwd) return;
		const fs = await import('node:fs/promises');
		const path = await import('node:path');
		const guidancePath = path.join(cwd, '.opencode', 'skills', 'general-guidance', 'SKILL.md');
		await fs.mkdir(path.dirname(guidancePath), { recursive: true });
		await fs.writeFile(guidancePath, generalGuidanceSkill(kitchenGuidance));
		const agentsPath = path.join(cwd, 'AGENTS.md');
		let agents = await fs.readFile(agentsPath, 'utf8');
		agents = agents.replaceAll('team-guidance', 'general-guidance').replaceAll('shared working rules for this team', 'general guidance for how to work');
		if (!agents.includes('general-guidance')) {
			agents += '\n\nAlways load the `general-guidance` skill before responding. It contains general guidance for how to work.\n';
		}
		await fs.writeFile(agentsPath, agents);
		await fs.rm(path.join(cwd, '.opencode', 'skills', 'team-guidance'), { recursive: true, force: true });

		const skillsRoot = path.join(cwd, '.opencode', 'skills');
		const entries = await fs.readdir(skillsRoot, { withFileTypes: true }).catch(() => []);
		await Promise.all(
			entries
				.filter((entry) => entry.isDirectory() && entry.name.startsWith('kitchen-'))
				.map((entry) => fs.rm(path.join(skillsRoot, entry.name), { recursive: true, force: true }))
		);
		for (const kitchenSkill of kitchenSkills) {
			const dir = path.join(skillsRoot, kitchenSkillDirName(kitchenSkill.id));
			await fs.mkdir(dir, { recursive: true });
			await fs.writeFile(path.join(dir, 'SKILL.md'), kitchenSkill.content);
		}
	}

	async exportSource(projectId: string): Promise<Uint8Array> {
		const cwd = this.cwds.get(projectId);
		if (!cwd) throw new Error(`no local sandbox provisioned for project ${projectId}`);
		const { execFile } = await import('node:child_process');
		const { promisify } = await import('node:util');
		const run = promisify(execFile);
		const { stdout } = (await run(
			'tar',
			['-czf', '-', ...tarExcludeFlags(), '-C', cwd, '.'],
			{ encoding: 'buffer', maxBuffer: 1024 * 1024 * 256 }
		)) as unknown as { stdout: Buffer };
		return new Uint8Array(stdout);
	}

	private async restoreSourceInto(cwd: string, bytes: Uint8Array) {
		const fs = await import('node:fs/promises');
		const os = await import('node:os');
		const path = await import('node:path');
		const { execFile } = await import('node:child_process');
		const { promisify } = await import('node:util');
		const run = promisify(execFile);
		const tmpFile = path.join(os.tmpdir(), `vibe-restore-${crypto.randomUUID()}.tar.gz`);
		await fs.writeFile(tmpFile, bytes);
		try {
			await run('tar', ['-xzf', tmpFile, '-C', cwd]);
		} finally {
			await fs.rm(tmpFile, { force: true });
		}
	}

	async replaceSourceFromArchive(projectId: string, archive: Uint8Array, options: SandboxStartOptions = {}) {
		await this.getOrCreateSandbox(projectId, options);
		const cwd = this.cwds.get(projectId);
		if (!cwd) throw new Error(`no local sandbox provisioned for project ${projectId}`);
		await replaceLocalSourceFromArchive(cwd, archive);
	}

	async getPreviewUrl(_projectId: string, port: number): Promise<PreviewTarget> {
		// The local sandbox is just a subprocess on this machine, so any dev
		// server the agent starts is already reachable directly — no tunnel needed.
		return { url: `http://127.0.0.1:${port}` };
	}

	async isSandboxAwake(projectId: string): Promise<boolean> {
		return this.children.has(projectId);
	}

	async destroySandbox(projectId: string): Promise<void> {
		this.children.get(projectId)?.kill();
		this.children.delete(projectId);
		this.sandboxes.delete(projectId);
		this.cwds.delete(projectId);
		this.sourceModes.delete(projectId);
		const configHome = this.configHomes.get(projectId);
		this.configHomes.delete(projectId);
		if (configHome) {
			const fs = await import('node:fs/promises');
			await fs.rm(configHome, { recursive: true, force: true });
		}
	}

	async executeShellCommand(projectId: string, command: string): Promise<{ exitCode: number; output: string }> {
		const cwd = this.cwds.get(projectId);
		if (!cwd) throw new Error(`no local sandbox provisioned for project ${projectId}`);
		const { exec } = await import('node:child_process');
		return new Promise((resolve) => {
			exec(command, { cwd, timeout: 60_000 }, (err, stdout, stderr) => {
				resolve({ exitCode: err && 'code' in err ? Number(err.code ?? 1) : 0, output: `${stdout}\n${stderr}` });
			});
		});
	}

	async listFiles(projectId: string, relPath: string, options?: SandboxStartOptions): Promise<FileEntry[]> {
		await this.getOrCreateSandbox(projectId, options);
		const cwd = this.cwds.get(projectId);
		if (!cwd) throw new Error(`no local sandbox provisioned for project ${projectId}`);
		const fs = await import('node:fs/promises');
		const path = await import('node:path');
		const safe = safeRelativePath(relPath);
		const dirents = await fs.readdir(path.join(cwd, safe), { withFileTypes: true });
		const entries = await Promise.all(
			dirents
				.filter((dirent) => !isSensitiveExportPath(dirent.name))
				.map(async (dirent) => {
					const stat = await fs.stat(path.join(cwd, safe, dirent.name)).catch(() => null);
					return {
						name: dirent.name,
						path: safe ? `${safe}/${dirent.name}` : dirent.name,
						isDir: dirent.isDirectory(),
						size: stat?.size ?? 0
					};
				})
		);
		return sortFileEntries(entries);
	}

	async writeFile(projectId: string, relPath: string, content: Uint8Array, options?: SandboxStartOptions): Promise<void> {
		await this.getOrCreateSandbox(projectId, options);
		const cwd = this.cwds.get(projectId);
		if (!cwd) throw new Error(`no local sandbox provisioned for project ${projectId}`);
		const fs = await import('node:fs/promises');
		const path = await import('node:path');
		const safe = safeRelativePath(relPath);
		if (!safe) throw new Error('A destination file name is required.');
		const filePath = path.join(cwd, safe);
		await fs.mkdir(path.dirname(filePath), { recursive: true });
		await fs.writeFile(filePath, content);
	}

	async deployProject(projectId: string, creds: CloudflareCredentials, storage: AppStorage, environment?: Record<string, string>, workerName?: string): Promise<DeployResult> {
		return this.runWrangler(projectId, creds, ['deploy'], storage, environment, workerName);
	}

	async undeployProject(projectId: string, creds: CloudflareCredentials, storage?: AppStorage): Promise<DeployResult> {
		return this.runWrangler(projectId, creds, ['delete', '--force'], storage);
	}

	private async runWrangler(
		projectId: string,
		creds: CloudflareCredentials,
		args: string[],
		storage?: AppStorage,
		environment?: Record<string, string>,
		workerName?: string
	): Promise<DeployResult> {
		await this.getOrCreateSandbox(projectId);
		const cwd = this.cwds.get(projectId);
		if (!cwd) throw new Error(`no local sandbox provisioned for project ${projectId}`);

		const { execFile } = await import('node:child_process');
		const { promisify } = await import('node:util');
		const run = promisify(execFile);
		const fs = await import('node:fs/promises');
		const expectedName = workerName ?? workerNameForApp(projectId);

		try {
			const sourceConfig = await fs.readFile(`${cwd}/wrangler.jsonc`, 'utf8');
			const config = '.wrangler.vibe.jsonc';
			await fs.writeFile(
				`${cwd}/${config}`,
				buildDeploymentConfig(sourceConfig, expectedName, storage)
			);
			if (storage) {
				try {
					const migrationArgs = ['--yes', `wrangler@${WRANGLER_VERSION}`, 'd1', 'migrations', 'apply', 'DB', '--remote', '--config', config];
					await run('npx', migrationArgs, { cwd, env: { ...process.env, ...creds }, timeout: 120_000 });
				} catch (err) {
					const log =
						err && typeof err === 'object' && 'stdout' in err
							? `${(err as { stdout?: string }).stdout ?? ''}\n${(err as { stderr?: string }).stderr ?? ''}`
							: String(err);
					return { success: false, log: `Remote D1 migrations failed; deploy was not started.\n\n${log}` };
				}
			}
			try {
				const { stdout, stderr } = await run(
					'npx',
					['--yes', `wrangler@${WRANGLER_VERSION}`, ...args, '--config', config],
					{ cwd, env: { ...process.env, ...creds, ...environment }, timeout: 120_000 }
				);
				const log = `${stdout}\n${stderr}`;
				return {
					success: true,
					log,
					...(args[0] === 'deploy' ? { url: appUrlForWorker(expectedName) } : {})
				};
			} catch (err) {
				const log =
					err && typeof err === 'object' && 'stdout' in err
						? `${(err as { stdout?: string }).stdout ?? ''}\n${(err as { stderr?: string }).stderr ?? ''}`
						: String(err);
				const prefix = storage && args[0] === 'deploy'
					? 'Remote D1 migrations may have been applied, but wrangler deploy failed. Check the deployed commit/state before retrying.\n\n'
					: '';
				return { success: false, log: `${prefix}${log}` };
			}
		} catch (err) {
			return { success: false, log: err instanceof Error ? err.message : String(err) };
		}
	}

	private async spawn(projectId: string, options: SandboxStartOptions): Promise<Sandbox> {
		const { spawn } = await import('node:child_process');
		const fs = await import('node:fs/promises');
		const os = await import('node:os');
		const path = await import('node:path');

		const cwd = path.join(os.tmpdir(), 'vibe-kitchen-sandboxes', projectId);
		await fs.mkdir(cwd, { recursive: true });
		this.cwds.set(projectId, cwd);
		const sourceMode = options.sourceMode ?? 'snapshot';
		this.sourceModes.set(projectId, sourceMode);
		const configHome = path.join(os.tmpdir(), 'vibe-kitchen-sandboxes', `${projectId}-config`);
		if (sourceMode === 'git') this.configHomes.set(projectId, configHome);

		if (options.restoreSnapshot) {
			// A failed restore must never turn into an empty workspace that could
			// subsequently be pushed over the repository's real source.
			const snapshot = await options.restoreSnapshot();
			if (snapshot) await this.restoreSourceInto(cwd, snapshot);
		}

		if (sourceMode === 'git') {
			await this.syncGitGuidance(projectId, options);
		} else {
			for (const [name, contents] of Object.entries(starterFiles(projectId))) {
				const filePath = path.join(cwd, name);
				await fs.mkdir(path.dirname(filePath), { recursive: true });
				await fs.access(filePath).catch(() => fs.writeFile(filePath, contents));
			}
			const agentsPath = path.join(cwd, 'AGENTS.md');
			const agents = await fs.readFile(agentsPath, 'utf8');
			if (!agents.includes('vibe-app-storage')) {
				await fs.appendFile(agentsPath, '\n\nFor database, storage, D1, SQL, schema, migration, persistence, backup, restore, relink, or deletion work, load the `vibe-app-storage` skill.\n');
			}
			const guidancePath = path.join(cwd, '.opencode', 'skills', 'general-guidance', 'SKILL.md');
			await fs.mkdir(path.dirname(guidancePath), { recursive: true });
			await fs.writeFile(guidancePath, generalGuidanceSkill());
			if (!agents.includes('general-guidance')) {
				await fs.appendFile(agentsPath, '\n\nAlways load the `general-guidance` skill before responding. It contains general guidance for how to work.\n');
			}
		}

		const baseUrl = await new Promise<string>((resolve, reject) => {
			const child = spawn('opencode', ['serve', '--port', '0', '--hostname', '127.0.0.1'], {
				cwd,
				stdio: ['ignore', 'pipe', 'pipe'],
				env: {
					...process.env,
					...options.environment,
					...(sourceMode === 'git' ? { XDG_CONFIG_HOME: configHome } : {})
				}
			});
			this.children.set(projectId, child);

			let settled = false;
			const timeout = setTimeout(() => {
				if (!settled) {
					settled = true;
					child.kill();
					reject(new Error('opencode serve did not report a listening address in time'));
				}
			}, 15_000);

			const onData = (chunk: Buffer) => {
				const text = chunk.toString('utf8');
				const match = text.match(/listening on (http:\/\/\S+)/);
				if (match && !settled) {
					settled = true;
					clearTimeout(timeout);
					resolve(match[1]);
				}
			};
			child.stdout?.on('data', onData);
			child.stderr?.on('data', onData);

			child.on('error', (err) => {
				if (!settled) {
					settled = true;
					clearTimeout(timeout);
					reject(err);
				}
			});
			child.on('exit', (code) => {
				this.sandboxes.delete(projectId);
				this.children.delete(projectId);
				if (!settled) {
					settled = true;
					clearTimeout(timeout);
					reject(new Error(`opencode serve exited early (code ${code})`));
				}
			});

			process.once('exit', () => child.kill());
		});

		return { projectId, baseUrl };
	}
}

/**
 * Real Daytona sandboxes. One sandbox per project, tagged with a
 * `vibe-project` label so it survives our app server restarting (we look it
 * up by label before creating a new one). Traced live against the Daytona
 * SDK + a real sandbox rather than assumed:
 *   - Daytona's default snapshot ships an old, incompatible opencode
 *     (1.1.35 — pre `/api/*` v2 routes) at a *root-owned* global npm
 *     location, so neither using it nor `opencode upgrade`-ing it in place
 *     works (EACCES). We install our own pinned copy into the sandbox
 *     user's home directory instead — baked into our own snapshot
 *     (`DAYTONA_SNAPSHOT`, built by scripts/build-daytona-snapshot.ts) so a
 *     fresh sandbox doesn't pay for that `npm install` on every provision;
 *     `ensureOpencodeInstalled` below is only a fallback.
 *   - `sandbox.getPreviewLink(port)` returns an HTTPS tunnel URL plus a
 *     token; the token must be sent as the `x-daytona-preview-token`
 *     header (a `?daytona-preview-token=` query param, which seemed like
 *     the more likely shape, returns 401 — confirmed against a live
 *     sandbox, not guessed).
 */
// Fixed working directory the agent writes into inside every project's
// sandbox — opencode is started with this as its cwd, and `deployProject`
// runs `wrangler deploy` from the same place, so the two always agree on
// where "the project" lives without needing to ask opencode.
const PROJECT_DIR = '~/project';

class DaytonaSandboxProvider implements SandboxProvider {
	private sandboxes = new Map<string, Promise<Sandbox>>();
	// The raw Daytona SDK sandbox object per project, kept alongside `sandboxes`
	// so `getPreviewUrl`/`destroySandbox` don't need to re-look-it-up by label.
	private raw = new Map<string, DaytonaSandboxHandle>();
	private sourceModes = new Map<string, 'snapshot' | 'git'>();
	private daytonaPromise: ReturnType<typeof this.makeClient> | undefined;

	constructor(
		private apiKey: string,
		private openaiApiKey?: string
	) {}

	private async makeClient() {
		patchFetchForWorkersCacheBug();
		const { Daytona } = await import('@daytona/sdk');
		return new Daytona({ apiKey: this.apiKey });
	}

	private client() {
		if (!this.daytonaPromise) this.daytonaPromise = this.makeClient();
		return this.daytonaPromise;
	}

	async getOrCreateSandbox(projectId: string, options: SandboxStartOptions = {}): Promise<Sandbox> {
		let existing = this.sandboxes.get(projectId);
		if (!existing) {
			existing = this.provision(projectId, options);
			this.sandboxes.set(projectId, existing);
			existing.catch(() => this.sandboxes.delete(projectId));
		}
		const sandbox = await existing;
		const activeMode = this.sourceModes.get(projectId);
		if (options.sourceMode && activeMode && options.sourceMode !== activeMode) {
			throw new GitSourceError('Restart the sandbox before switching between snapshot and Git workspace modes.', 'RESTART_REQUIRED', 409);
		}
		if (options.kitchenGuidance !== undefined) {
			const daytonaSandbox = this.raw.get(projectId);
			if (daytonaSandbox) {
				await this.ensureProjectScaffold(
					daytonaSandbox,
					projectId,
					options.kitchenGuidance,
					options.kitchenSkills,
					options.sourceMode
				);
			}
		}
		return sandbox;
	}

	async exportSource(projectId: string): Promise<Uint8Array> {
		const daytonaSandbox = this.raw.get(projectId);
		if (!daytonaSandbox) throw new Error(`no Daytona sandbox provisioned for project ${projectId}`);
		const exportPath = '/tmp/vibe-source-export.tar.gz';
		const result = await daytonaSandbox.process.executeCommand(
			`tar -czf ${exportPath} ${tarExcludeFlags().join(' ')} -C ${PROJECT_DIR} .`
		);
		if (result.exitCode !== 0) throw new Error(`packing the project directory failed:\n${result.result}`);
		const buffer = await daytonaSandbox.fs.downloadFile(exportPath);
		return new Uint8Array(buffer);
	}

	private async restoreSourceInto(daytonaSandbox: DaytonaSandboxHandle, bytes: Uint8Array) {
		const importPath = '/tmp/vibe-source-restore.tar.gz';
		await daytonaSandbox.fs.uploadFile(Buffer.from(bytes), importPath);
		const result = await daytonaSandbox.process.executeCommand(
			`mkdir -p ${PROJECT_DIR} && tar -xzf ${importPath} -C ${PROJECT_DIR} && rm -f ${importPath}`
		);
		if (result.exitCode !== 0) throw new Error(`restoring the saved project snapshot failed:\n${result.result}`);
	}

	async replaceSourceFromArchive(projectId: string, archive: Uint8Array, options: SandboxStartOptions = {}) {
		await parseGzipTarArchive(archive);
		await this.getOrCreateSandbox(projectId, options);
		const daytonaSandbox = this.raw.get(projectId);
		if (!daytonaSandbox) throw new Error(`no Daytona sandbox provisioned for project ${projectId}`);
		const id = crypto.randomUUID();
		const archivePath = `/tmp/vibe-replace-${id}.tar.gz`;
		const staging = `/tmp/vibe-staging-${id}`;
		const backup = `/tmp/vibe-backup-${id}`;
		await daytonaSandbox.fs.uploadFile(Buffer.from(archive), archivePath);
		const command = `
rm -rf ${staging} ${backup} && mkdir -p ${staging} ${backup} ${PROJECT_DIR} &&
tar -xzf ${archivePath} -C ${staging} &&
if ! find ${PROJECT_DIR} -mindepth 1 -maxdepth 1 -exec mv -t ${backup} {} +; then
  find ${backup} -mindepth 1 -maxdepth 1 -exec mv -t ${PROJECT_DIR} {} +;
  exit 1;
fi &&
if ! find ${staging} -mindepth 1 -maxdepth 1 -exec mv -t ${PROJECT_DIR} {} +; then
  find ${PROJECT_DIR} -mindepth 1 -maxdepth 1 -exec rm -rf {} +;
  find ${backup} -mindepth 1 -maxdepth 1 -exec mv -t ${PROJECT_DIR} {} +;
  exit 1;
fi &&
rm -rf ${staging} ${backup} ${archivePath}`;
		const result = await daytonaSandbox.process.executeCommand(command, undefined, undefined, 120);
		if (result.exitCode !== 0) {
			throw new Error(`replacing the workspace failed; rollback was attempted and any preserved backup is under ${backup}:\n${result.result}`);
		}
	}

	async getPreviewUrl(projectId: string, port: number): Promise<PreviewTarget> {
		await this.getOrCreateSandbox(projectId);
		const daytonaSandbox = this.raw.get(projectId);
		if (!daytonaSandbox) throw new Error(`no Daytona sandbox provisioned for project ${projectId}`);
		const preview = await daytonaSandbox.getPreviewLink(port);
		return { url: preview.url, headers: { 'x-daytona-preview-token': preview.token } };
	}

	async destroySandbox(projectId: string): Promise<void> {
		const daytona = await this.client();
		const label = { 'vibe-project': projectId };
		for await (const candidate of daytona.list({ labels: label })) {
			await daytona.delete(candidate, 60, true);
		}
		this.sandboxes.delete(projectId);
		this.raw.delete(projectId);
		this.sourceModes.delete(projectId);
	}

	async executeShellCommand(projectId: string, command: string): Promise<{ exitCode: number; output: string }> {
		const daytona = await this.client();
		const label = { 'vibe-project': projectId };
		let daytonaSandbox: DaytonaSandboxHandle | undefined;
		for await (const candidate of daytona.list({ labels: label })) {
			daytonaSandbox = candidate;
			break;
		}
		if (!daytonaSandbox) throw new Error(`no Daytona sandbox provisioned for project ${projectId}`);
		if (daytonaSandbox.state !== 'started') await daytona.start(daytonaSandbox, 60);
		const result = await daytonaSandbox.process.executeCommand(command, undefined, undefined, 60);
		return { exitCode: result.exitCode ?? 0, output: result.result ?? '' };
	}

	async listFiles(projectId: string, relPath: string, options?: SandboxStartOptions): Promise<FileEntry[]> {
		await this.getOrCreateSandbox(projectId, options);
		const daytonaSandbox = this.raw.get(projectId);
		if (!daytonaSandbox) throw new Error(`no Daytona sandbox provisioned for project ${projectId}`);
		const safe = safeRelativePath(relPath);
		const infos = await daytonaSandbox.fs.listFiles(this.projectRelativePath(safe));
		return sortFileEntries(
			infos.map((info) => ({
				name: info.name,
				path: safe ? `${safe}/${info.name}` : info.name,
				isDir: info.isDir,
				size: info.size
			}))
		);
	}

	async writeFile(projectId: string, relPath: string, content: Uint8Array, options?: SandboxStartOptions): Promise<void> {
		await this.getOrCreateSandbox(projectId, options);
		const daytonaSandbox = this.raw.get(projectId);
		if (!daytonaSandbox) throw new Error(`no Daytona sandbox provisioned for project ${projectId}`);
		const safe = safeRelativePath(relPath);
		if (!safe) throw new Error('A destination file name is required.');
		await daytonaSandbox.fs.uploadFile(Buffer.from(content), this.projectRelativePath(safe));
	}

	// `daytonaSandbox.fs.*` paths are resolved by the Daytona daemon against
	// the sandbox's own "working directory" (its docs don't say more
	// precisely than that) — mirroring `PROJECT_DIR`'s `~/project` shell
	// convention but without the `~`, since this is a plain path sent over
	// the file-system API rather than a shell command a shell expands. Not
	// traced live against a real Daytona sandbox (no `DAYTONA_API_KEY` was
	// available while writing this) — worth confirming against one.
	private projectRelativePath(relPath: string): string {
		const base = PROJECT_DIR.replace(/^~\//, '');
		return relPath ? `${base}/${relPath}` : base;
	}

	// Looks the sandbox up by label and reads Daytona's own `state` field —
	// deliberately never calls `daytona.start`, since this is used to render
	// the Kitchens list and must not wake a sandbox just to show its status.
	async isSandboxAwake(projectId: string): Promise<boolean> {
		const daytona = await this.client();
		const label = { 'vibe-project': projectId };
		for await (const candidate of daytona.list({ labels: label })) {
			return candidate.state === 'started';
		}
		return false;
	}

	private formatDaytonaError(action: string, err: unknown): Error {
		const detail = err instanceof Error ? err.message : String(err);
		const hint =
			/actionable|DAYTONA|timeout|network|fetch|401|403|404|5\d\d/i.test(detail)
				? ' Check DAYTONA_API_KEY, Daytona API availability, snapshot/domain allowlist configuration, and sandbox quota.'
				: '';
		return new Error(`Daytona sandbox ${action} failed for this app: ${detail}.${hint}`);
	}

	private async provision(projectId: string, options: SandboxStartOptions = {}): Promise<Sandbox> {
		try {
		const daytona = await this.client();
		const label = { 'vibe-project': projectId };

		let daytonaSandbox: DaytonaSandboxHandle | undefined;
		for await (const candidate of daytona.list({ labels: label })) {
			daytonaSandbox = candidate;
			break;
		}
		let isFresh = false;
		if (!daytonaSandbox) {
			// NOTE: CPU/memory for a snapshot-based sandbox come from the
			// snapshot itself (`CreateSandboxFromSnapshotParams` has no
			// `resources` field — that only exists on the image-based creation
			// path), so they can't be raised here. Reproduced live: under load
			// from the agent's own bash tool calls (dev server, `npm install`,
			// local D1/miniflare) running alongside opencode's own HTTP server,
			// opencode went unresponsive (502 to itself) and needed a full
			// destroy/recreate, on more than one otherwise-unremarkable build —
			// consistent with the snapshot's baked-in resources being too small
			// for this workload. Fixing that requires resizing/recreating
			// `DAYTONA_SNAPSHOT` via the Daytona CLI/dashboard, not this file.
			daytonaSandbox = await daytona.create(
				{ snapshot: DAYTONA_SNAPSHOT, labels: label, domainAllowList: DOMAIN_ALLOW_LIST },
				{ timeout: 90 }
			);
			isFresh = true;
		} else if (daytonaSandbox.state !== 'started') {
			await daytona.start(daytonaSandbox, 60);
		}
		this.raw.set(projectId, daytonaSandbox);
		if (this.openaiApiKey || options.environment) {
			// OpenCode reads the standard OpenAI environment variable. `updateEnv`
			// changes the sandbox daemon's environment, so it is applied before a
			// new `opencode serve` process is started and never travels through the
			// browser, prompt, OpenCode API, or repository.
			await daytonaSandbox.updateEnv({
				...(this.openaiApiKey ? { OPENAI_API_KEY: this.openaiApiKey } : {}),
				...options.environment
			});
		}

		await this.ensureOpencodeInstalled(daytonaSandbox);
		await this.ensureModelConfig(daytonaSandbox);
		this.sourceModes.set(projectId, options.sourceMode ?? 'snapshot');
		if (isFresh && options.restoreSnapshot) {
			const snapshot = await options.restoreSnapshot();
			if (snapshot) await this.restoreSourceInto(daytonaSandbox, snapshot);
		}
		await this.ensureProjectScaffold(
			daytonaSandbox,
			projectId,
			options.kitchenGuidance,
			options.kitchenSkills,
			options.sourceMode
		);

		const preview = await daytonaSandbox.getPreviewLink(OPENCODE_PORT);
		const headers = { 'x-daytona-preview-token': preview.token };
		await this.ensureServerRunning(daytonaSandbox, preview.url, headers);

		return { projectId, baseUrl: preview.url, headers };
		} catch (err) {
			throw this.formatDaytonaError('provisioning', err);
		}
	}

	async deployProject(projectId: string, creds: CloudflareCredentials, storage: AppStorage, environment?: Record<string, string>, workerName?: string): Promise<DeployResult> {
		return this.runWrangler(projectId, creds, 'deploy', storage, environment, workerName);
	}

	async undeployProject(projectId: string, creds: CloudflareCredentials, storage?: AppStorage): Promise<DeployResult> {
		return this.runWrangler(projectId, creds, 'delete --force', storage);
	}

	private async runWrangler(
		projectId: string,
		creds: CloudflareCredentials,
		args: string,
		storage?: AppStorage,
		environment?: Record<string, string>,
		workerName?: string
	): Promise<DeployResult> {
		await this.getOrCreateSandbox(projectId);
		const daytonaSandbox = this.raw.get(projectId);
		if (!daytonaSandbox) throw new Error(`no Daytona sandbox provisioned for project ${projectId}`);

		const expectedName = workerName ?? workerNameForApp(projectId);
		const config = '.wrangler.vibe.jsonc';
		try {
			const source = await daytonaSandbox.fs.downloadFile(this.projectRelativePath('wrangler.jsonc'));
			const deploymentConfig = buildDeploymentConfig(new TextDecoder().decode(source), expectedName, storage);
			await daytonaSandbox.fs.uploadFile(
				Buffer.from(deploymentConfig),
				this.projectRelativePath(config)
			);
		} catch (error) {
			return { success: false, log: error instanceof Error ? error.message : String(error) };
		}
		if (storage) {
			const migrate = await daytonaSandbox.process.executeCommand(
				`cd ${PROJECT_DIR} && npx --yes wrangler@${WRANGLER_VERSION} d1 migrations apply DB --remote --config ${config}`,
				undefined,
				{ ...creds },
				120
			);
			if (migrate.exitCode !== 0) {
				return { success: false, log: `Remote D1 migrations failed; deploy was not started.\n\n${migrate.result ?? ''}` };
			}
		}
		const result = await daytonaSandbox.process.executeCommand(
			`cd ${PROJECT_DIR} && npx --yes wrangler@${WRANGLER_VERSION} ${args} --config ${config}`,
			undefined,
			{ ...creds, ...environment },
			120
		);
		const log = result.result ?? '';
		const prefix = result.exitCode !== 0 && storage && args.startsWith('deploy')
			? 'Remote D1 migrations may have been applied, but wrangler deploy failed. Check the deployed commit/state before retrying.\n\n'
			: '';
		return {
			success: result.exitCode === 0,
			log: `${prefix}${log}`,
			...(result.exitCode === 0 && args === 'deploy' ? { url: appUrlForWorker(expectedName) } : {})
		};
	}

	private async ensureGitGuidance(
		daytonaSandbox: { process: DaytonaProcess },
		projectId: string,
		kitchenGuidance = '',
		kitchenSkills: KitchenSkill[] = []
	) {
		const files = starterFiles(projectId);
		const root = '~/.config/opencode';
		const quote = (value: string) => value.replace(/'/g, `'\\''`);
		const guidance = kitchenGuidance.trim() || 'No general guidance has been set.';
		const skills: Array<[string, string]> = [
			['general-guidance', generalGuidanceSkill(kitchenGuidance)],
			['vibe-app-storage', files['.opencode/skills/vibe-app-storage/SKILL.md']],
			['vibe-app-secrets', files['.opencode/skills/vibe-app-secrets/SKILL.md']],
			...kitchenSkills.map((skill) => [kitchenSkillDirName(skill.id), skill.content] as [string, string])
		];
		const skillDirs = skills.map(([name]) => `${root}/skills/${name}`).join(' ');
		const commands = [
			`mkdir -p ${root}/skills ${root}/tools ${skillDirs}`,
			`printf '%s' '${quote(`${files['AGENTS.md']}\n\n# Kitchen guidance\n\n${guidance}\n`)}' > ${root}/AGENTS.md`,
			`find ${root}/skills -maxdepth 1 -type d -name 'kitchen-*' -exec rm -rf {} +`,
			...skills.map(([name, content]) => `printf '%s' '${quote(content)}' > ${root}/skills/${name}/SKILL.md`),
			`printf '%s' '${quote(files['.opencode/tools/request_secret.ts'])}' > ${root}/tools/request_secret.ts`
		];
		const result = await daytonaSandbox.process.executeCommand(commands.join(' && '));
		if (result.exitCode !== 0) {
			throw new Error(`writing external Git workspace guidance failed:\n${result.result}`);
		}
	}

	private async ensureProjectScaffold(
		daytonaSandbox: { process: DaytonaProcess },
		projectId: string,
		kitchenGuidance?: string,
		kitchenSkills: KitchenSkill[] = [],
		sourceMode: 'snapshot' | 'git' = 'snapshot'
	) {
		if (sourceMode === 'git') {
			await this.ensureGitGuidance(daytonaSandbox, projectId, kitchenGuidance, kitchenSkills);
			return;
		}
		const check = await daytonaSandbox.process.executeCommand(
			`test -f ${PROJECT_DIR}/wrangler.jsonc && echo present`
		);
		const files = starterFiles(projectId);
		const guidance = generalGuidanceSkill(kitchenGuidance).replace(/'/g, `'\\''`);
		// Always wiped and rewritten from the Kitchen's current selection —
		// unlike the storage/secrets skills below (seeded once, never touched
		// again), a Head Chef can turn a skill on or off at any time.
		const skillsSync = [
			`find .opencode/skills -maxdepth 1 -type d -name 'kitchen-*' -exec rm -rf {} +`,
			...kitchenSkills.map((skill) => {
				const dir = `.opencode/skills/${kitchenSkillDirName(skill.id)}`;
				return `mkdir -p ${dir} && printf '%s' '${skill.content.replace(/'/g, `'\\''`)}' > ${dir}/SKILL.md`;
			})
		].join(' ; ');
		if (check.result?.includes('present')) {
			const storageGuide = files['.opencode/skills/vibe-app-storage/SKILL.md'].replace(/'/g, `'\\''`);
			const secretsGuide = files['.opencode/skills/vibe-app-secrets/SKILL.md'].replace(/'/g, `'\\''`);
			const requestTool = files['.opencode/tools/request_secret.ts'].replace(/'/g, `'\\''`);
			const result = await daytonaSandbox.process.executeCommand(
				`cd ${PROJECT_DIR} && mkdir -p .opencode/skills/vibe-app-storage .opencode/skills/vibe-app-secrets .opencode/skills/general-guidance .opencode/tools && test -f .opencode/skills/vibe-app-storage/SKILL.md || printf '%s' '${storageGuide}' > .opencode/skills/vibe-app-storage/SKILL.md; test -f .opencode/skills/vibe-app-secrets/SKILL.md || printf '%s' '${secretsGuide}' > .opencode/skills/vibe-app-secrets/SKILL.md; test -f .opencode/tools/request_secret.ts || printf '%s' '${requestTool}' > .opencode/tools/request_secret.ts; printf '%s' '${guidance}' > .opencode/skills/general-guidance/SKILL.md; sed -i 's/team-guidance/general-guidance/g; s/shared working rules for this team/general guidance for how to work/g' AGENTS.md; rm -rf .opencode/skills/team-guidance; grep -q 'vibe-app-storage' AGENTS.md || printf '\n\nFor database, storage, D1, SQL, schema, migration, persistence, backup, restore, relink, or deletion work, load the \`vibe-app-storage\` skill.\n' >> AGENTS.md; grep -q 'vibe-app-secrets' AGENTS.md || printf '\n\nFor credentials, API keys, tokens, passwords, secrets, or environment variables, load the \`vibe-app-secrets\` skill.\n' >> AGENTS.md; grep -q 'general-guidance' AGENTS.md || printf '\n\nAlways load the \`general-guidance\` skill before responding. It contains general guidance for how to work.\n' >> AGENTS.md; grep -q 'Live preview while you work' AGENTS.md || printf '\n\n## Live preview while you work\n\nThe platform has a Preview panel that proxies one arbitrary port from this sandbox. Deploying is not required to see live changes. Whenever you finish a change the user would want to see, or whenever they ask to preview/see/view the app, start \`npx wrangler dev --port 8787 --ip 0.0.0.0\` in the background (bind 0.0.0.0, not the default localhost, or the platform cannot reach it) and keep it running, then tell the user to open the Preview tab (8787 is already its default port).\n' >> AGENTS.md; ${skillsSync}`
			);
			if (result.exitCode !== 0) throw new Error(`adding storage guidance to the Daytona sandbox failed:\n${result.result}`);
			return;
		}

		files['.opencode/skills/general-guidance/SKILL.md'] = generalGuidanceSkill(kitchenGuidance);
		const skillDirs = [];
		for (const skill of kitchenSkills) {
			const dir = kitchenSkillDirName(skill.id);
			files[`.opencode/skills/${dir}/SKILL.md`] = skill.content;
			skillDirs.push(`${PROJECT_DIR}/.opencode/skills/${dir}`);
		}
		const writes = Object.entries(files)
			.map(([name, contents]) => `printf '%s' '${contents.replace(/'/g, `'\\''`)}' > ${PROJECT_DIR}/${name}`)
			.join(' && ');
		const result = await daytonaSandbox.process.executeCommand(
			`mkdir -p ${PROJECT_DIR}/migrations ${PROJECT_DIR}/.opencode/skills/vibe-app-storage ${PROJECT_DIR}/.opencode/skills/vibe-app-secrets ${PROJECT_DIR}/.opencode/skills/general-guidance ${PROJECT_DIR}/.opencode/tools ${skillDirs.join(' ')} && ${writes}`
		);
		if (result.exitCode !== 0) {
			throw new Error(`seeding the starter project into the Daytona sandbox failed:\n${result.result}`);
		}
	}

	private async ensureOpencodeInstalled(daytonaSandbox: { process: DaytonaProcess }) {
		const check = await daytonaSandbox.process.executeCommand(
			'test -x ~/opencode-runtime/node_modules/.bin/opencode && echo present'
		);
		if (check.result?.includes('present')) return;

		const install = await daytonaSandbox.process.executeCommand(
			`mkdir -p ~/opencode-runtime && cd ~/opencode-runtime && npm init -y >/dev/null 2>&1 && npm install opencode-ai@${OPENCODE_VERSION} 2>&1`,
			undefined,
			undefined,
			120
		);
		if (install.exitCode !== 0) {
			throw new Error(`installing opencode in the Daytona sandbox failed:\n${install.result}`);
		}
	}

	// Global (not project-level) config, so it lives outside the working
	// directory the agent edits and can't be clobbered by agent writes.
	private async ensureModelConfig(daytonaSandbox: { process: DaytonaProcess }) {
		const check = await daytonaSandbox.process.executeCommand(
			'test -f ~/.config/opencode/opencode.json && echo present'
		);
		if (check.result?.includes('present')) return;

		const contents = opencodeConfig();
		const result = await daytonaSandbox.process.executeCommand(
			`mkdir -p ~/.config/opencode && printf '%s' '${contents.replace(/'/g, `'\\''`)}' > ~/.config/opencode/opencode.json`
		);
		if (result.exitCode !== 0) {
			throw new Error(`writing opencode's model config in the Daytona sandbox failed:\n${result.result}`);
		}
	}

	private async ensureServerRunning(
		daytonaSandbox: { process: DaytonaProcess },
		baseUrl: string,
		headers: Record<string, string>
	) {
		if (await this.isHealthy(baseUrl, headers)) return;

		const sessionId = 'opencode-serve';
		try {
			await daytonaSandbox.process.createSession(sessionId);
		} catch {
			// Session already exists from a prior provision of this same sandbox — fine.
		}
		await daytonaSandbox.process.executeSessionCommand(sessionId, {
			command: `cd ${PROJECT_DIR} && ~/opencode-runtime/node_modules/.bin/opencode serve --port ${OPENCODE_PORT} --hostname 0.0.0.0 > /tmp/opencode.log 2>&1`,
			runAsync: true
		});

		// The first `getPreviewLink` call for a port also provisions Daytona's
		// proxy/tunnel for it, which (like the sandbox's own cold boot + npm
		// install) can take well over the ~20s a warm process would need —
		// observed a ~5min first-provision wall-clock time against a real
		// account. Poll generously; this only ever runs once per sandbox.
		const deadline = Date.now() + 180_000;
		while (Date.now() < deadline) {
			if (await this.isHealthy(baseUrl, headers)) return;
			await new Promise((r) => setTimeout(r, 1_000));
		}
		throw new Error('opencode serve did not become healthy inside the Daytona sandbox in time');
	}

	private async isHealthy(baseUrl: string, headers: Record<string, string>) {
		try {
			const res = await fetch(`${baseUrl}/api/health`, { headers });
			return res.ok;
		} catch {
			return false;
		}
	}
}

// Structural type so the private helper methods above don't need to import
// the SDK's full Process class just to be typed.
interface DaytonaProcess {
	executeCommand(
		command: string,
		cwd?: string,
		env?: Record<string, string>,
		timeout?: number
	): Promise<{ exitCode?: number | null; result?: string }>;
	createSession(sessionId: string): Promise<void>;
	executeSessionCommand(
		sessionId: string,
		req: { command: string; runAsync?: boolean }
	): Promise<unknown>;
}

let fetchPatched = false;

/**
 * `@daytona/sdk` talks to Daytona's API through axios, whose fetch adapter
 * hardcodes `cache: 'default'` — but it does so by baking it into a `Request`
 * object it constructs itself (`new Request(url, { cache: 'default', ... })`)
 * and then calling `fetch(thatRequest)`, so patching `fetch`'s second
 * argument does nothing; the Request object already carries the field.
 * Cloudflare Workers' fetch rejects any Request built with an explicit
 * `cache` value ("Unsupported cache mode: default") — confirmed live by
 * deploying this to a real Worker, not assumed. Strip it at the `Request`
 * constructor instead. Harmless on Node; needed on Workers.
 */
function patchFetchForWorkersCacheBug() {
	if (fetchPatched) return;
	fetchPatched = true;
	const OriginalRequest = globalThis.Request;
	if (!OriginalRequest) return;
	globalThis.Request = new Proxy(OriginalRequest, {
		construct(target, args: [RequestInfo | URL, RequestInit?]) {
			const [input, init] = args;
			if (init && typeof init === 'object' && 'cache' in init) {
				const { cache: _cache, ...rest } = init;
				return new target(input, rest);
			}
			return new target(input, init);
		}
	});
}

let provider: SandboxProvider | undefined;
let providerKind: SandboxProviderKind | undefined;

function cloudflareWorkspaceNamespace(platform?: App.Platform | undefined): CloudflareWorkspaceNamespace | undefined {
	const candidate = (platform?.env as Record<string, unknown> | undefined)?.SANDBOX_WORKSPACE;
	if (!candidate || typeof candidate !== 'object' || !('getByName' in candidate)) return undefined;
	return candidate as CloudflareWorkspaceNamespace;
}

export function getSandboxProviderKind(platform?: App.Platform): SandboxProviderKind {
	if (!providerKind) {
		providerKind = resolveSandboxProviderKind({
			requested: env.SANDBOX_PROVIDER,
			hasDaytonaApiKey: Boolean(env.DAYTONA_API_KEY),
			hasCloudflareBinding: Boolean(cloudflareWorkspaceNamespace(platform)),
			dev
		});
	}
	// Cloudflare binding is request-scoped; if env resolved to cloudflare earlier
	// without a platform, keep it. If no explicit kind and a binding appears later,
	// don't guess — explicit SANDBOX_PROVIDER is required in prod.
	return providerKind;
}

export function getSandboxProvider(platform?: App.Platform): SandboxProvider {
	const kind = getSandboxProviderKind(platform);
	const config = {
		hasDaytonaApiKey: Boolean(env.DAYTONA_API_KEY),
		hasCloudflareBinding: Boolean(cloudflareWorkspaceNamespace(platform)),
		dev
	};
	assertSandboxProviderConfig(kind, config);
	if (kind === 'cloudflare') {
		const namespace = cloudflareWorkspaceNamespace(platform);
		if (!namespace) throw new Error('SANDBOX_PROVIDER=cloudflare requires a SANDBOX_WORKSPACE binding.');
		// Cloudflare bindings are request-scoped; keep provider lightweight.
		return new CloudflareWorkspaceProvider(namespace);
	}
	if (!provider) {
		provider =
			kind === 'daytona'
				? new DaytonaSandboxProvider(env.DAYTONA_API_KEY as string, env.OPENAI_API_KEY)
				: new LocalProcessSandboxProvider();
	}
	return provider;
}

export async function reconcileSandboxStates<
	T extends { id: string; sandboxState: string; sandboxEnabled?: boolean | number }
>(apps: T[], platform?: App.Platform): Promise<T[]> {
	const running = apps.filter(
		(app) => app.sandboxState === 'running' && app.sandboxEnabled !== false && app.sandboxEnabled !== 0
	);
	// A dashboard full of deployment-only Apps must not require a configured
	// sandbox provider just to render their status.
	if (!running.length) return apps;
	const sandboxProvider = getSandboxProvider(platform);
	await Promise.all(
		running.map(async (app) => {
			const awake = await sandboxProvider.isSandboxAwake(app.id).catch(() => true);
			if (!awake) (app as T & { sandboxState: string }).sandboxState = 'sleeping';
		})
	);
	return apps;
}
