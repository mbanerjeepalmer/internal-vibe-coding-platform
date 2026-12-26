import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { getSandboxProvider, workerNameForApp } from '$lib/server/opencode/sandbox';
import { requireAppAccess } from '$lib/server/authz';
import { getAppStorage, getOrCreateAppStorage } from '$lib/server/app-storage';
import { effectiveAppSecrets, effectiveKitchenSecrets } from '$lib/server/secrets';
import { getWorkerScriptId } from '$lib/server/cloudflare-access';
import { markSourceSaved } from '$lib/server/control-plane';
import { saveAppSource } from '$lib/server/app-source';
import { resolveSandboxStartOptions } from '$lib/server/sandbox-context';
import { getAppRepository, markRepositoryDeployed } from '$lib/server/git/control-plane';
import { gitHubClientForUser } from '$lib/server/git/server';
import { exportWorkspace } from '$lib/server/git/workspace';
import { GitSourceError } from '$lib/server/git/model';
import type { AuthEnv } from '$lib/server/auth';

// Resolution order mirrors resolveDefaultModel's Kitchen-override pattern:
// a Kitchen's own CLOUDFLARE_API_TOKEN/CLOUDFLARE_ACCOUNT_ID (stored as
// Kitchen secrets, deploy-only) beats the platform-wide Worker secret.
async function cfCreds(db: D1Database, kitchenId: string, platform: App.Platform | undefined) {
	const keyMaterial = platform?.env?.SECRET_ENCRYPTION_KEY;
	const kitchenSecrets = keyMaterial ? await effectiveKitchenSecrets(db, kitchenId, keyMaterial) : {};
	const token = kitchenSecrets.CLOUDFLARE_API_TOKEN ?? platform?.env?.CLOUDFLARE_API_TOKEN;
	const accountId = kitchenSecrets.CLOUDFLARE_ACCOUNT_ID ?? platform?.env?.CLOUDFLARE_ACCOUNT_ID;
	if (!token || !accountId) return null;
	return { CLOUDFLARE_API_TOKEN: token, CLOUDFLARE_ACCOUNT_ID: accountId };
}

export const POST: RequestHandler = async (event) => {
	const { db, user, app } = await requireAppAccess(event);
	try {
		const creds = await cfCreds(db, app.kitchenId, event.platform);
		if (!creds) {
			return json(
				{ success: false, log: 'Missing CLOUDFLARE_API_TOKEN/CLOUDFLARE_ACCOUNT_ID.' },
				{ status: 500 }
			);
		}
		const secrets = await effectiveAppSecrets(db, app.id, event.platform?.env.SECRET_ENCRYPTION_KEY);
		const provider = getSandboxProvider(event.platform);
		const options = await resolveSandboxStartOptions(db, app, event.platform, secrets, {
			userId: user.id,
			requestOrigin: event.url.origin
		});
		await provider.getOrCreateSandbox(app.id, options);

		const repository = await getAppRepository(db, app.id);
		if (repository) {
			if (!repository.baseCommit) {
				return json(
					{ success: false, code: 'SYNC_REQUIRED', log: 'Clone the Git repository before deploying this App.' },
					{ status: 409 }
				);
			}
			const { client } = await gitHubClientForUser(
				db,
				event.platform!.env as AuthEnv,
				user.id,
				event.url.origin
			);
			const files = await exportWorkspace(provider, app.id);
			const changes = await client.diff({ repository, commit: repository.baseCommit, files });
			if (changes.length) {
				return json(
					{
						success: false,
						code: 'WORKSPACE_DIRTY',
						log: `Deploy is locked to Git commit ${repository.baseCommit.slice(0, 12)}. Push or discard ${changes.length} uncommitted change(s) first.`
					},
					{ status: 409 }
				);
			}
		}

		const storage = await getOrCreateAppStorage(db, app.id, creds);
		const result = await provider.deployProject(app.id, creds, storage, secrets);
		if (result.success) {
			try {
				const existing = await db
					.prepare('SELECT cf_worker_id AS cfWorkerId FROM apps WHERE id = ?')
					.bind(app.id)
					.first<{ cfWorkerId: string | null }>();
				if (!existing?.cfWorkerId) {
					const workerId = await getWorkerScriptId(creds, workerNameForApp(app.id));
					if (workerId) await db.prepare('UPDATE apps SET cf_worker_id = ? WHERE id = ?').bind(workerId, app.id).run();
				}
			} catch {
				console.error('Unable to cache the Worker id for Access wiring');
			}
			if (repository?.baseCommit) {
				try {
					await markRepositoryDeployed(db, app.id, repository.baseCommit);
				} catch {
					console.error('Unable to record the deployed Git revision');
				}
			}
			const bucket = event.platform?.env.APP_SOURCE;
			if (bucket) {
				event.platform?.ctx.waitUntil(
					saveAppSource(bucket, app.id, provider)
						.then(() => markSourceSaved(db, app.id))
						.catch(() => console.error(`Could not save ${app.id}'s source after deploy`))
				);
			}
		}
		return json({ ...result, revision: repository?.baseCommit ?? null });
	} catch (error) {
		if (error instanceof GitSourceError) {
			return json({ success: false, code: error.code, log: error.message }, { status: error.status });
		}
		throw error;
	}
};

export const DELETE: RequestHandler = async (event) => {
	const { db, user, app } = await requireAppAccess(event);
	const creds = await cfCreds(db, app.kitchenId, event.platform);
	if (!creds) {
		return json(
			{ success: false, log: 'Missing CLOUDFLARE_API_TOKEN/CLOUDFLARE_ACCOUNT_ID.' },
			{ status: 500 }
		);
	}
	const storage = await getAppStorage(db, app.id);
	const provider = getSandboxProvider(event.platform);
	const options = await resolveSandboxStartOptions(db, app, event.platform, undefined, {
		userId: user.id,
		requestOrigin: event.url.origin
	});
	await provider.getOrCreateSandbox(app.id, options);
	const result = await provider.undeployProject(app.id, creds, storage ?? undefined);
	return json(result);
};
