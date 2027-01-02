import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { getSandboxProvider, workerNameForApp } from '$lib/server/opencode/sandbox';
import { requireSandboxAccess } from '$lib/server/authz';
import { getAppStorage, getOrCreateAppStorage } from '$lib/server/app-storage';
import { ensureAppAccessApplication } from '$lib/server/app-access-policy';
import { effectiveAppSecrets } from '$lib/server/secrets';
import { getDeployCredentials } from '$lib/server/deploy-credentials';
import { getWorkerScriptId } from '$lib/server/cloudflare-access';
import { markSourceSaved } from '$lib/server/control-plane';
import { saveAppSource } from '$lib/server/app-source';
import { resolveSandboxStartOptions } from '$lib/server/sandbox-context';
import { getAppRepository, markRepositoryDeployed } from '$lib/server/git/control-plane';
import { gitHubClientForUser } from '$lib/server/git/server';
import { exportWorkspace } from '$lib/server/git/workspace';
import { GitSourceError } from '$lib/server/git/model';
import { DeploymentError } from '$lib/server/deployment-errors';
import { withDeploymentLease } from '$lib/server/deployment-lease';
import type { AuthEnv } from '$lib/server/auth';

type Access = Awaited<ReturnType<typeof requireSandboxAccess>>;
type Event = Parameters<RequestHandler>[0];

function errorResponse(error: unknown) {
	if (error instanceof DeploymentError || error instanceof GitSourceError) {
		return json(
			{ success: false, code: error.code, log: error.message, deploymentId: error instanceof DeploymentError ? error.deploymentId : undefined },
			{ status: error.status }
		);
	}
	throw error;
}

async function post(event: Event, { db, user, app }: Access) {
	try {
		const creds = await getDeployCredentials(db, app.kitchenId, event.platform);
		if (!creds) {
			return json(
				{ success: false, log: 'Set CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID in Kitchen secrets to manage this deployment.' },
				{ status: 409 }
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

		await ensureAppAccessApplication(db, app.id, creds);
		const storage = await getOrCreateAppStorage(db, app.id, creds);
		const result = await provider.deployProject(app.id, creds, storage, secrets, workerNameForApp(app.id, app.subdomain));
		if (result.success) {
			try {
				const existing = await db
					.prepare('SELECT cf_worker_id AS cfWorkerId FROM apps WHERE id = ?')
					.bind(app.id)
					.first<{ cfWorkerId: string | null }>();
				if (!existing?.cfWorkerId) {
					const workerId = await getWorkerScriptId(creds, workerNameForApp(app.id, app.subdomain));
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
		return errorResponse(error);
	}
}

async function undeploy(event: Event, { db, user, app }: Access) {
	const creds = await getDeployCredentials(db, app.kitchenId, event.platform);
	if (!creds) {
		return json(
			{ success: false, log: 'Set CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID in Kitchen secrets to manage this deployment.' },
			{ status: 409 }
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
}

export const POST: RequestHandler = async (event) => {
	const access = await requireSandboxAccess(event);
	try {
		return await withDeploymentLease(access.db, access.app.id, () => post(event, access));
	} catch (error) {
		return errorResponse(error);
	}
};

export const DELETE: RequestHandler = async (event) => {
	const access = await requireSandboxAccess(event);
	try {
		return await withDeploymentLease(access.db, access.app.id, () => undeploy(event, access));
	} catch (error) {
		return errorResponse(error);
	}
};
