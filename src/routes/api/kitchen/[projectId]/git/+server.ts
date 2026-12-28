import { isHttpError, json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { assertSandboxEnabled, requireAppAccess } from '$lib/server/authz';
import type { AuthEnv } from '$lib/server/auth';
import {
	getAppRepository,
	getGitConnection,
	getGitHubAccountId,
	linkAppRepository,
	unlinkAppRepository,
	type AppRepository
} from '$lib/server/git/control-plane';
import { refreshGitConnection } from '$lib/server/git/server';
import { GitSourceError } from '$lib/server/git/model';
import { cloneWorkspace, pullWorkspace, pushWorkspace } from '$lib/server/git/sync';
import { d1SyncStore } from '$lib/server/git/sync-d1';
import { getSandboxProvider } from '$lib/server/opencode/sandbox';
import { resolveSandboxStartOptions } from '$lib/server/sandbox-context';
import { DeploymentError } from '$lib/server/deployment-errors';
import { withDeploymentLease } from '$lib/server/deployment-lease';

function repositoryView(repository: AppRepository) {
	return {
		owner: repository.owner,
		repo: repository.name,
		branch: repository.branch,
		baseCommit: repository.baseCommit,
		remoteCommit: repository.remoteCommit,
		deployedCommit: repository.deployedCommit,
		createdAt: repository.createdAt,
		updatedAt: repository.updatedAt,
		workspaceSyncRequired: repository.baseCommit === null
	};
}

function errorResponse(error: unknown) {
	if (isHttpError(error)) throw error;
	if (error instanceof DeploymentError) {
		return json({ error: error.message, code: error.code, deploymentId: error.deploymentId }, { status: error.status });
	}
	if (error instanceof GitSourceError) {
		return json({ error: error.message, code: error.code }, { status: error.status });
	}
	console.error('Unexpected Git route failure');
	return json({ error: 'The Git operation failed unexpectedly.', code: 'API_ERROR' }, { status: 500 });
}

export const GET: RequestHandler = async (event) => {
	const { db, user, app } = await requireAppAccess(event);
	const env = event.platform!.env as AuthEnv;
	const [connection, repository, accountId] = await Promise.all([
		getGitConnection(db, user.id),
		getAppRepository(db, app.id),
		getGitHubAccountId(db, user.id)
	]);
	return json({
		configured: Boolean(env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET),
		accountLinked: Boolean(accountId),
		connection,
		repository: repository ? repositoryView(repository) : null
	});
};

export const POST: RequestHandler = async (event) => {
	const { db, user, app } = await requireAppAccess(event);
	const env = event.platform!.env as AuthEnv;
	try {
		const body = (await event.request.json().catch(() => ({}))) as {
			action?: string;
			owner?: string;
			repo?: string;
			branch?: string;
			name?: string;
			description?: string;
			message?: string;
			private?: boolean;
			replaceWorkspace?: boolean;
			discardChanges?: boolean;
		};
		const action = body.action ?? '';
		const actions = new Set(['unlink', 'syncConnection', 'repositories', 'link', 'create', 'clone', 'pull', 'push']);
		if (!actions.has(action)) throw new GitSourceError('Unknown Git action.', 'API_ERROR');
		// Repository metadata and linking remain available to deployment-only
		// Apps; only operations that touch the editor workspace need the switch.
		if (action === 'clone' || action === 'pull' || action === 'push') assertSandboxEnabled(app);
		if (action === 'unlink') {
			await withDeploymentLease(db, app.id, () => unlinkAppRepository(db, user, app.id));
			return json({ success: true, repository: null });
		}
		if (!env.GITHUB_CLIENT_ID || !env.GITHUB_CLIENT_SECRET) {
			throw new GitSourceError('GitHub OAuth is not configured on this Vibe Kitchen instance.', 'API_ERROR', 503);
		}
		const { client, connection } = await refreshGitConnection(db, env, user.id, event.url.origin);
		if (action === 'syncConnection') return json({ connection });
		if (action === 'repositories') return json({ repositories: await client.listRepositories(), connection });

		const requireHeadChef = () => {
			if (app.role !== 'head_chef') {
				throw new GitSourceError('Only a Head Chef can change the App repository.', 'UNAUTHORIZED', 403);
			}
		};
		if (action === 'link' || action === 'create' || action === 'clone') requireHeadChef();
		if ((action === 'link' || action === 'create') && (await getAppRepository(db, app.id))) {
			throw new GitSourceError('This App already has a repository. Unlink it before choosing another.', 'API_ERROR', 409);
		}
		if (action === 'link') {
			if (!body.owner || !body.repo || !body.branch) {
				throw new GitSourceError('Owner, repository, and branch are required.', 'INVALID_REPOSITORY');
			}
			const ref = { owner: body.owner, repo: body.repo, branch: body.branch };
			const repository = await client.getRepository(ref);
			if (!repository.permissions.pull) {
				throw new GitSourceError('Your GitHub account cannot read that repository.', 'UNAUTHORIZED', 403);
			}
			const head = await client.getBranch(ref);
			const linked = await withDeploymentLease(db, app.id, () =>
				linkAppRepository(db, user, app.id, ref, head)
			);
			if (!linked) throw new GitSourceError('Repository link disappeared after creation.', 'NOT_FOUND', 404);
			return json({ repository: repositoryView(linked), connection });
		}
		if (action === 'create') {
			if (!body.name) throw new GitSourceError('Repository name is required.', 'INVALID_REPOSITORY');
			const created = await client.createRepository({
				name: body.name,
				description: body.description,
				private: body.private ?? true
			});
			const ref = { owner: created.owner, repo: created.name, branch: created.defaultBranch };
			const head = await client.getBranch(ref);
			const linked = await withDeploymentLease(db, app.id, () =>
				linkAppRepository(db, user, app.id, ref, head)
			);
			if (!linked) throw new GitSourceError('Repository link disappeared after creation.', 'NOT_FOUND', 404);
			return json({ repository: repositoryView(linked), connection, created: true });
		}

		const repository = await getAppRepository(db, app.id);
		if (!repository) {
			throw new GitSourceError('Link a GitHub repository before using workspace sync.', 'SYNC_REQUIRED', 409);
		}
		const options = await resolveSandboxStartOptions(db, app, event.platform, undefined, {
			userId: user.id,
			requestOrigin: event.url.origin
		});
		const provider = getSandboxProvider(event.platform);
		await provider.getOrCreateSandbox(app.id, options);
		const input = {
			appId: app.id,
			repository,
			client,
			provider,
			options,
			store: d1SyncStore(db, app.id, event.platform?.env.APP_SOURCE)
		};
		const refreshRepository = async () => {
			const current = await getAppRepository(db, app.id);
			if (!current) throw new GitSourceError('Repository was unlinked before workspace sync.', 'SYNC_REQUIRED', 409);
			input.repository = current;
		};

		if (action === 'clone') {
			const synced = await withDeploymentLease(db, app.id, async () => {
				await refreshRepository();
				return cloneWorkspace({ ...input, replaceWorkspace: body.replaceWorkspace === true });
			});
			return json({
				success: true,
				action,
				...synced,
				repository: synced.repository ? repositoryView(synced.repository) : null,
				connection
			});
		}
		if (action === 'pull') {
			const synced = await withDeploymentLease(db, app.id, async () => {
				await refreshRepository();
				return pullWorkspace({
					...input,
					discardChanges: body.discardChanges === true,
					canDiscard: app.role === 'head_chef'
				});
			});
			return json({
				success: true,
				action,
				...synced,
				repository: synced.repository ? repositoryView(synced.repository) : null,
				connection
			});
		}
		if (action === 'push') {
			const synced = await withDeploymentLease(db, app.id, async () => {
				await refreshRepository();
				return pushWorkspace({
					...input,
					message: body.message ?? '',
					author: { name: user.name || user.email, email: user.email }
				});
			});
			return json({
				success: true,
				action,
				...synced,
				repository: synced.repository ? repositoryView(synced.repository) : null,
				connection
			});
		}
		throw new GitSourceError('Unknown Git action.', 'API_ERROR');
	} catch (error) {
		return errorResponse(error);
	}
};
