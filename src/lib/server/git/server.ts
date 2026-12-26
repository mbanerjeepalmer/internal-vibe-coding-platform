import { createAuth, type AuthEnv } from '../auth.ts';
import { GitHubClient } from './github.ts';
import { getGitHubAccountId, syncGitConnection } from './control-plane.ts';
import { GitSourceError } from './model.ts';

/**
 * Resolve a GitHub client entirely on the server. The user id always comes
 * from the validated Better Auth session at the route boundary, never from a
 * repository URL or browser-supplied account id.
 */
export async function gitHubClientForUser(
	db: D1Database,
	env: AuthEnv,
	userId: string,
	requestOrigin: string
) {
	const accountId = await getGitHubAccountId(db, userId);
	if (!accountId) {
		throw new GitSourceError('Connect GitHub before using repository operations.', 'UNAUTHORIZED', 401);
	}
	try {
		const auth = createAuth(env, requestOrigin);
		const token = await auth.api.getAccessToken({ body: { accountId, userId } });
		if (!token?.accessToken) throw new Error('No access token returned');
		return { accountId, client: new GitHubClient({ token: token.accessToken }) };
	} catch (error) {
		if (error instanceof GitSourceError) throw error;
		throw new GitSourceError(
			'GitHub authorization is unavailable or expired. Reconnect GitHub and try again.',
			'UNAUTHORIZED',
			401
		);
	}
}

export async function refreshGitConnection(
	db: D1Database,
	env: AuthEnv,
	userId: string,
	requestOrigin: string
) {
	const { accountId, client } = await gitHubClientForUser(db, env, userId, requestOrigin);
	const identity = await client.getAuthenticatedUser();
	const connection = await syncGitConnection(db, userId, accountId, identity);
	return { client, connection };
}
