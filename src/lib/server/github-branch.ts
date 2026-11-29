import { validBranch } from './github-pull-request.ts';

/** Create a branch on GitHub from a known remote branch, without exposing the token to the agent. */
export async function createGitHubBranch(repository: string, base: string, name: string, token: string, request: typeof fetch = fetch) {
	if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9_.-]{1,100}$/.test(repository)) throw new Error('Invalid repository.');
	if (!validBranch(base) || !validBranch(name) || base === name) throw new Error('Choose two different valid branch names.');
	if (!token || /[\r\n]/.test(token)) throw new Error('Invalid GitHub token.');
	const [owner, repo] = repository.split('/');
	const root = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
	const headers = { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json', 'User-Agent': 'vibe-kitchen', 'X-GitHub-Api-Version': '2022-11-28' };
	// GitHub resolves branch names with slashes in this endpoint.
	const baseResponse = await request(`${root}/branches/${encodeURIComponent(base)}`, { headers, redirect: 'error' });
	if (!baseResponse.ok) throw new Error(`GitHub could not find the base branch (HTTP ${baseResponse.status}).`);
	const baseInfo = await baseResponse.json() as { commit?: { sha?: unknown } };
	const sha = baseInfo.commit?.sha;
	if (typeof sha !== 'string' || !/^[a-f0-9]{40}$/.test(sha)) throw new Error('GitHub returned an invalid base commit.');
	const response = await request(`${root}/git/refs`, { method: 'POST', headers, redirect: 'error', body: JSON.stringify({ ref: `refs/heads/${name}`, sha }) });
	if (!response.ok) throw new Error(`GitHub could not create the branch (HTTP ${response.status}). It may already exist or the token may lack write access.`);
	const data = await response.json() as { ref?: unknown; object?: { sha?: unknown } };
	if (data.ref !== `refs/heads/${name}` || data.object?.sha !== sha) throw new Error('GitHub returned an invalid branch result.');
	return { name, sha };
}
