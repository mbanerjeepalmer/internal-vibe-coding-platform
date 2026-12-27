import { getAppAccess, type UserIdentity } from '../control-plane.ts';
import {
	GitSourceError,
	repositoryRef,
	validateCommit,
	type GitRepositoryRef
} from './model.ts';

export type GitConnection = {
	userId: string;
	accountId: string;
	username: string;
	createdAt: string;
	updatedAt: string;
};

export type AppRepository = GitRepositoryRef & {
	appId: string;
	name: string;
	baseCommit: string | null;
	remoteCommit: string | null;
	deployedCommit: string | null;
	linkedBy: string;
	createdAt: string;
	updatedAt: string;
};

const now = () => new Date().toISOString();

export async function getGitHubAccountId(db: D1Database, userId: string) {
	const account = await db
		.prepare('SELECT id FROM account WHERE userId = ? AND providerId = \'github\' ORDER BY createdAt DESC LIMIT 1')
		.bind(userId)
		.first<{ id: string }>();
	return account?.id ?? null;
}

export async function getGitConnection(db: D1Database, userId: string): Promise<GitConnection | null> {
	return db
		.prepare(
			`SELECT c.user_id AS userId, c.account_id AS accountId, c.username, c.created_at AS createdAt, c.updated_at AS updatedAt
			 FROM git_connections c
			 JOIN account a ON a.id = c.account_id AND a.userId = c.user_id AND a.providerId = 'github'
			 WHERE c.user_id = ?`
		)
		.bind(userId)
		.first<GitConnection>();
}

/** Cache only the public GitHub login; the OAuth token remains in Better Auth. */
export async function syncGitConnection(
	db: D1Database,
	userId: string,
	accountId: string,
	identity: { login: string }
) {
	const account = await db
		.prepare('SELECT id FROM account WHERE id = ? AND userId = ? AND providerId = \'github\'')
		.bind(accountId, userId)
		.first<{ id: string }>();
	if (!account) throw new GitSourceError('GitHub account does not belong to the signed-in user.', 'UNAUTHORIZED', 403);
	const username = identity.login.trim();
	if (!username || username.length > 100) throw new GitSourceError('GitHub returned an invalid username.', 'API_ERROR', 502);
	const timestamp = now();
	await db
		.prepare(
			`INSERT INTO git_connections (user_id, account_id, provider, username, created_at, updated_at)
			 VALUES (?, ?, 'github', ?, ?, ?)
			 ON CONFLICT(user_id) DO UPDATE SET account_id = excluded.account_id, username = excluded.username, updated_at = excluded.updated_at`
		)
		.bind(userId, accountId, username, timestamp, timestamp)
		.run();
	return getGitConnection(db, userId);
}

export async function getAppRepository(db: D1Database, appId: string): Promise<AppRepository | null> {
	const row = await db
		.prepare(
			`SELECT app_id AS appId, owner, name, branch, base_commit AS baseCommit,
			 remote_commit AS remoteCommit, deployed_commit AS deployedCommit,
			 linked_by AS linkedBy, created_at AS createdAt, updated_at AS updatedAt
			 FROM app_repositories WHERE app_id = ?`
		)
		.bind(appId)
		.first<{
			appId: string;
			owner: string;
			name: string;
			branch: string;
			baseCommit: string | null;
			remoteCommit: string | null;
			deployedCommit: string | null;
			linkedBy: string;
			createdAt: string;
			updatedAt: string;
		}>();
	return row ? { ...row, repo: row.name } : null;
}

export async function linkAppRepository(
	db: D1Database,
	actor: UserIdentity,
	appId: string,
	input: GitRepositoryRef,
	remoteHead: string
) {
	const app = await getAppAccess(db, actor.id, appId);
	if (!app) throw new GitSourceError('App not found.', 'NOT_FOUND', 404);
	if (app.role !== 'head_chef') {
		throw new GitSourceError('Only a Head Chef can link a repository.', 'UNAUTHORIZED', 403);
	}
	const ref = repositoryRef(input);
	const head = validateCommit(remoteHead);
	if (await getAppRepository(db, appId)) {
		throw new GitSourceError('This App already has a repository. Unlink it before choosing another.', 'API_ERROR', 409);
	}
	const timestamp = now();
	try {
		// Keep apps.git_branch as the legacy unique per-Kitchen placeholder.
		// app_repositories is authoritative for the real repository branch;
		// copying e.g. "main" into apps would collide across unrelated repos.
		await db
			.prepare(
				`INSERT INTO app_repositories
				 (app_id, owner, name, branch, remote_commit, linked_by, created_at, updated_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
			)
			.bind(appId, ref.owner, ref.repo, ref.branch, head, actor.id, timestamp, timestamp)
			.run();
	} catch (error) {
		if (String(error).includes('UNIQUE')) {
			throw new GitSourceError('That repository branch is already linked to another App or this App is already linked.', 'API_ERROR', 409);
		}
		throw error;
	}
	return getAppRepository(db, appId);
}

/** Removes only the association. Workspace files and R2 checkpoints are untouched. */
export async function unlinkAppRepository(db: D1Database, actor: UserIdentity, appId: string) {
	const app = await getAppAccess(db, actor.id, appId);
	if (!app) throw new GitSourceError('App not found.', 'NOT_FOUND', 404);
	if (app.role !== 'head_chef') {
		throw new GitSourceError('Only a Head Chef can unlink a repository.', 'UNAUTHORIZED', 403);
	}
	await db.prepare('DELETE FROM app_repositories WHERE app_id = ?').bind(appId).run();
}

/**
 * Compare-and-swap the workspace's base commit. A stale pull/push cannot mark a
 * newer workspace as synced. The remote branch itself is protected separately
 * by GitHubClient.push's expected-head check and force:false ref update.
 */
export async function markRepositorySynced(
	db: D1Database,
	appId: string,
	expectedBase: string | null,
	newHead: string,
	remoteHead = newHead
) {
	const base = expectedBase === null ? null : validateCommit(expectedBase);
	const head = validateCommit(newHead);
	const remote = validateCommit(remoteHead);
	const timestamp = now();
	const result = base === null
		? await db
			.prepare(
				`UPDATE app_repositories SET base_commit = ?, remote_commit = ?, updated_at = ?
				 WHERE app_id = ? AND base_commit IS NULL`
			)
			.bind(head, remote, timestamp, appId)
			.run()
		: await db
			.prepare(
				`UPDATE app_repositories SET base_commit = ?, remote_commit = ?, updated_at = ?
				 WHERE app_id = ? AND base_commit = ?`
			)
			.bind(head, remote, timestamp, appId, base)
			.run();
	return result.meta.changes === 1;
}

export async function markRepositoryDeployed(db: D1Database, appId: string, deployedCommit: string) {
	const commit = validateCommit(deployedCommit);
	// Exact-commit deployment is independent of the editor workspace's base.
	// The WHERE clause only protects against the repository being unlinked
	// while a build is running; it must not require base_commit == deployed.
	const result = await db
		.prepare('UPDATE app_repositories SET deployed_commit = ?, updated_at = ? WHERE app_id = ?')
		.bind(commit, now(), appId)
		.run();
	return result.meta.changes === 1;
}
