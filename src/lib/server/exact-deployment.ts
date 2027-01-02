import type { AuthEnv } from './auth.ts';
import type { AppStorage } from './app-storage.ts';
import { ensureAppAccessApplication } from './app-access-policy.ts';
import { buildDeploymentConfig } from './deployment-config.ts';
import type { AppRepository } from './git/control-plane.ts';
import { GitSourceError, validateCommit, type GitWorkspaceFile } from './git/model.ts';
import { appUrlForWorker, workerNameForApp } from './worker-naming.ts';
import {
	prepareWorkerDeployment,
	WorkerContractError,
	type DeploymentCredentials,
	type WorkerDeploymentInput,
	type WorkerDeploymentResult
} from './worker-deployment.ts';

export type ExactDeploymentContext = {
	db: D1Database;
	platform: App.Platform;
	user: { id: string };
	/** Repository owner's GitHub authorization, when different from the caller. */
	gitHubUserId?: string;
	app: { id: string; kitchenId: string; subdomain: string | null };
	credentials: DeploymentCredentials;
	requestOrigin: string;
	commit: string;
	/** Internal stage marker used for credential-safe failure observability. */
	stage?: string;
};

type Runner = { deploy(input: WorkerDeploymentInput): Promise<WorkerDeploymentResult> };
type HealthResult = { ok: boolean; status?: number };

type ExactDeploymentOverrides = {
	getRepository?: (db: D1Database, appId: string) => Promise<AppRepository | null>;
	loadCommit?: (repository: AppRepository, commit: string) => Promise<GitWorkspaceFile[]>;
	getStorage?: (db: D1Database, appId: string, credentials: DeploymentCredentials) => Promise<AppStorage>;
	getSecrets?: (db: D1Database, appId: string, keyMaterial: string | undefined) => Promise<Record<string, string>>;
	ensureAccess?: (db: D1Database, appId: string, credentials: DeploymentCredentials) => Promise<unknown>;
	getRunner?: () => Runner;
	markDeployed?: (db: D1Database, appId: string, commit: string) => Promise<boolean>;
	healthCheck?: (url: string) => Promise<HealthResult>;
	cacheWorkerId?: () => Promise<void>;
};

export type ExactDeploymentResult = WorkerDeploymentResult & {
	revision: string;
	healthStatus?: number;
};

function validAppUrl(value: string): URL {
	const url = new URL(value);
	if (
		url.protocol !== 'https:' ||
		!url.hostname.endsWith('.vibe.kitchen') ||
		url.username ||
		url.password ||
		(url.port && url.port !== '443')
	) {
		throw new Error('Refusing to smoke-test a non-Vibe-Kitchen App URL.');
	}
	return url;
}

/** Retry only the platform-derived App URL, never repository or Wrangler output. */
export async function checkDeployedWorker(
	value: string,
	fetchImpl: typeof fetch = globalThis.fetch.bind(globalThis),
	attempts = 12,
	delayMs = 5000
): Promise<HealthResult> {
	const url = validAppUrl(value);
	const healthUrl = new URL('/health', url);
	let status: number | undefined;
	for (let attempt = 0; attempt < attempts; attempt += 1) {
		try {
			const response = await fetchImpl(healthUrl, {
				redirect: 'follow',
				headers: { 'cache-control': 'no-cache' },
				signal: AbortSignal.timeout(10_000)
			});
			status = response.status;
			await response.body?.cancel().catch(() => {});
			if (response.ok) return { ok: true, status };
		} catch {
			// A new custom domain and certificate can take a few seconds to become reachable.
		}
		if (attempt + 1 < attempts && delayMs > 0) {
			await new Promise((resolve) => setTimeout(resolve, delayMs));
		}
	}
	return { ok: false, status };
}

/** Deploy one authorized, exact Git commit without provisioning an editor sandbox. */
export async function deployExactCommit(
	context: ExactDeploymentContext,
	overrides: ExactDeploymentOverrides = {}
): Promise<ExactDeploymentResult> {
	context.stage = 'repository';
	const commit = validateCommit(context.commit);
	const getRepository = overrides.getRepository ?? (async (db: D1Database, appId: string) => {
		const { getAppRepository } = await import('./git/control-plane.ts');
		return getAppRepository(db, appId);
	});
	const repository = await getRepository(context.db, context.app.id);
	if (!repository) {
		throw new GitSourceError('Link a GitHub repository before using exact-commit deployment.', 'SYNC_REQUIRED', 409);
	}

	const loadCommit = overrides.loadCommit ?? (async (ref: AppRepository, sha: string) => {
		context.stage = 'githubAuth';
		const { gitHubClientForUser } = await import('./git/server.ts');
		const { client } = await gitHubClientForUser(
			context.db,
			context.platform.env as AuthEnv,
			context.gitHubUserId ?? context.user.id,
			context.requestOrigin
		);
		context.stage = 'githubClone';
		return client.cloneCommit(ref, sha);
	});
	context.stage = 'loadCommit';
	const files = await loadCommit(repository, commit);
	// Contract validation deliberately precedes Access, D1 creation, and container start.
	context.stage = 'contractValidation';
	const prepared = await prepareWorkerDeployment(files);
	context.stage = 'runtimeSecrets';
	const getSecrets = overrides.getSecrets ?? (async (db: D1Database, appId: string, keyMaterial: string | undefined) => {
		const { effectiveRuntimeSecrets } = await import('./secrets.ts');
		return effectiveRuntimeSecrets(db, appId, keyMaterial);
	});
	const secrets = await getSecrets(context.db, context.app.id, context.platform.env.SECRET_ENCRYPTION_KEY);
	const conflicts = prepared.publicVariables.filter((name) => Object.hasOwn(secrets, name));
	if (conflicts.length) {
		throw new WorkerContractError([
			{
				code: 'SECRET_VAR_CONFLICT',
				message: `Public vars conflict with runtime secret names: ${conflicts.sort().join(', ')}. Remove them from vars and use secret controls.`,
				field: 'vars'
			}
		]);
	}
	context.stage = 'access';
	const ensureAccess = overrides.ensureAccess ?? ensureAppAccessApplication;
	await ensureAccess(context.db, context.app.id, context.credentials);
	context.stage = 'storage';
	const getStorage = overrides.getStorage ?? (async (db: D1Database, appId: string, credentials: DeploymentCredentials) => {
		const { getOrCreateAppStorage } = await import('./app-storage.ts');
		return getOrCreateAppStorage(db, appId, credentials);
	});
	const storage = await getStorage(context.db, context.app.id, context.credentials);
	const workerName = workerNameForApp(context.app.id, context.app.subdomain);
	const publicUrl = appUrlForWorker(workerName);
	const deploymentConfig = buildDeploymentConfig(prepared.configSource, workerName, storage);
	const getRunner = overrides.getRunner ?? (() => {
		const namespace = context.platform.env.WORKER_BUILDER;
		if (!namespace) {
			throw new GitSourceError('Exact-commit deployment is not configured on this Vibe Kitchen instance.', 'API_ERROR', 503);
		}
		return namespace.getByName(`app:${context.app.id.toLowerCase()}`);
	});
	context.stage = 'runner';
	const deployment = await getRunner().deploy({
		archive: prepared.archive,
		deploymentConfig,
		hasPackage: prepared.hasPackage,
		hasMigrations: prepared.hasMigrations,
		credentials: context.credentials,
		secrets
	});
	// The platform target is authoritative even if a runner or Wrangler output
	// contains an old workers.dev link.
	const result = { ...deployment, url: deployment.deployed ? publicUrl : undefined };
	const base = { ...result, revision: commit };

	if (!result.success) return base;
	if (!result.url) {
		return { ...base, success: false, log: `${result.log}\nDeployment completed without an App URL.` };
	}
	context.stage = 'healthCheck';
	const healthCheck = overrides.healthCheck ?? checkDeployedWorker;
	const health = await healthCheck(result.url);
	if (!health.ok) {
		return {
			...base,
			success: false,
			healthStatus: health.status,
			log: `${result.log}\nDeployed App smoke check failed${health.status ? ` with HTTP ${health.status}` : ''}. The revision was not recorded as successfully deployed.`
		};
	}

	context.stage = 'metadata';
	const markDeployed = overrides.markDeployed ?? (async (db: D1Database, appId: string, sha: string) => {
		const { markRepositoryDeployed } = await import('./git/control-plane.ts');
		return markRepositoryDeployed(db, appId, sha);
	});
	if (!(await markDeployed(context.db, context.app.id, commit))) {
		return {
			...base,
			success: false,
			healthStatus: health.status,
			log: `${result.log}\nThe Worker deployed, but the repository was unlinked or changed before its revision could be recorded.`
		};
	}
	const cacheWorkerId = overrides.cacheWorkerId ?? (async () => {
		try {
			const existing = await context.db
				.prepare('SELECT cf_worker_id AS cfWorkerId FROM apps WHERE id = ?')
				.bind(context.app.id)
				.first<{ cfWorkerId: string | null }>();
			if (!existing?.cfWorkerId) {
				const { getWorkerScriptId } = await import('./cloudflare-access.ts');
				const workerId = await getWorkerScriptId(context.credentials, workerName);
				if (workerId) {
					await context.db.prepare('UPDATE apps SET cf_worker_id = ? WHERE id = ?').bind(workerId, context.app.id).run();
				}
			}
		} catch {
			// Access wiring can be repaired by a later deploy; do not flip a
			// successful deployment into a failure over this best-effort cache.
		}
	});
	context.stage = 'accessCache';
	await cacheWorkerId();
	context.stage = 'complete';
	return { ...base, healthStatus: health.status };
}
