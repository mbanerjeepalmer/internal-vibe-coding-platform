import {
	DEFAULT_ARCHIVE_LIMITS,
	parseGzipTarArchive,
	readLimitedResponse
} from './archive.ts';
import { diffGitSource } from './source-sync.ts';
import {
	GitSourceError,
	normalizeRepositoryPart,
	parseRepository,
	repositoryRef,
	validateCommit,
	validateCommitMessage,
	type GitRepositoryRef,
	type GitTreeEntry,
	type GitWorkspaceFile
} from './model.ts';

const API_VERSION = '2026-03-10';
const JSON_LIMIT = 16 * 1024 * 1024;

export type GitHubRepository = {
	id: number;
	name: string;
	fullName: string;
	owner: string;
	private: boolean;
	defaultBranch: string;
	description: string | null;
	htmlUrl: string;
	updatedAt: string;
	permissions: { pull: boolean; push: boolean; admin: boolean };
};

export type GitHubIdentity = { login: string; name: string | null; email: string | null };

export type GitPushResult = {
	commit: string;
	changed: boolean;
	changeCount: number;
};

type GitHubClientOptions = {
	token: string;
	fetch?: typeof fetch;
	/** Test-only alternative endpoint; production always uses api.github.com. */
	apiBaseUrl?: string;
};

type RawRepository = {
	id: number;
	name: string;
	full_name: string;
	owner: { login: string };
	private: boolean;
	default_branch: string;
	description: string | null;
	html_url: string;
	updated_at: string;
	permissions?: { pull?: boolean; push?: boolean; admin?: boolean };
};

function mapRepository(repository: RawRepository): GitHubRepository {
	return {
		id: repository.id,
		name: repository.name,
		fullName: repository.full_name,
		owner: repository.owner.login,
		private: repository.private,
		defaultBranch: repository.default_branch,
		description: repository.description,
		htmlUrl: repository.html_url,
		updatedAt: repository.updated_at,
		permissions: {
			pull: repository.permissions?.pull ?? true,
			push: repository.permissions?.push ?? false,
			admin: repository.permissions?.admin ?? false
		}
	};
}

function repoPath(repository: { owner: string; repo: string }, suffix = '') {
	return `/repos/${encodeURIComponent(repository.owner)}/${encodeURIComponent(repository.repo)}${suffix}`;
}

function base64(bytes: Uint8Array) {
	let binary = '';
	for (let offset = 0; offset < bytes.byteLength; offset += 0x8000) {
		binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
	}
	return btoa(binary);
}

export class GitHubClient {
	private readonly token: string;
	private readonly fetchImpl: typeof fetch;
	private readonly apiBaseUrl: string;

	constructor(options: GitHubClientOptions) {
		if (!options.token) throw new GitSourceError('GitHub is not connected.', 'UNAUTHORIZED', 401);
		this.token = options.token;
		// Workers native fetch requires its global receiver. Calling it as a
		// client method otherwise fails with "Illegal invocation".
		this.fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
		this.apiBaseUrl = (options.apiBaseUrl ?? 'https://api.github.com').replace(/\/$/, '');
	}

	private async raw(path: string, init: RequestInit = {}) {
		const headers = new Headers(init.headers);
		headers.set('Accept', 'application/vnd.github+json');
		headers.set('User-Agent', 'Vibe-Kitchen/1.0');
		headers.set('Authorization', `Bearer ${this.token}`);
		headers.set('X-GitHub-Api-Version', API_VERSION);
		if (init.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
		return this.fetchImpl(`${this.apiBaseUrl}${path}`, { ...init, headers, redirect: 'follow' });
	}

	private async error(response: Response): Promise<never> {
		let message = `GitHub request failed (${response.status}).`;
		try {
			const bytes = await readLimitedResponse(response, 1024 * 1024, 'GitHub error response');
			const body = JSON.parse(new TextDecoder().decode(bytes)) as { message?: string };
			if (body.message) message = body.message;
		} catch (error) {
			if (error instanceof GitSourceError && error.code === 'ARCHIVE_TOO_LARGE') throw error;
		}
		if (response.status === 401 || response.status === 403) {
			throw new GitSourceError(`GitHub access failed: ${message} Reconnect GitHub or check repository permissions.`, 'UNAUTHORIZED', response.status);
		}
		if (response.status === 404) {
			throw new GitSourceError('GitHub repository, branch, or object was not found. Check the name and your access.', 'NOT_FOUND', 404);
		}
		if (response.status === 409) {
			throw new GitSourceError(`GitHub reported a conflict: ${message}`, 'REMOTE_CHANGED', 409);
		}
		throw new GitSourceError(`GitHub request failed: ${message}`, 'API_ERROR', response.status);
	}

	private async json<T>(path: string, init: RequestInit = {}): Promise<T> {
		const response = await this.raw(path, init);
		if (!response.ok) await this.error(response);
		const bytes = await readLimitedResponse(response, JSON_LIMIT, 'GitHub API response');
		try {
			return JSON.parse(new TextDecoder().decode(bytes)) as T;
		} catch {
			throw new GitSourceError('GitHub returned an invalid JSON response.', 'API_ERROR', 502);
		}
	}

	async getAuthenticatedUser() {
		return this.json<GitHubIdentity>('/user');
	}

	async listRepositories() {
		const repositories: GitHubRepository[] = [];
		for (let page = 1; page <= 5; page += 1) {
			const query = new URLSearchParams({
				per_page: '100',
				page: String(page),
				sort: 'updated',
				affiliation: 'owner,collaborator,organization_member',
				visibility: 'all'
			});
			const batch = await this.json<RawRepository[]>(`/user/repos?${query}`);
			repositories.push(...batch.map(mapRepository));
			if (batch.length < 100) break;
		}
		return repositories;
	}

	async getRepository(input: { owner: string; repo: string }) {
		const { owner, repo } = parseRepository(`${input.owner}/${input.repo}`);
		return mapRepository(await this.json<RawRepository>(repoPath({ owner, repo })));
	}

	async createRepository(input: { name: string; description?: string; private?: boolean }) {
		const name = normalizeRepositoryPart(input.name, 'repo');
		const repository = await this.json<RawRepository>('/user/repos', {
			method: 'POST',
			body: JSON.stringify({
				name,
				description: input.description?.trim() || undefined,
				private: input.private ?? true,
				auto_init: true
			})
		});
		return mapRepository(repository);
	}

	async getBranch(input: GitRepositoryRef) {
		const ref = repositoryRef(input);
		const result = await this.json<{ commit: { sha: string } }>(
			repoPath(ref, `/branches/${encodeURIComponent(ref.branch)}`)
		);
		return validateCommit(result.commit.sha);
	}

	private async getCommit(repository: GitRepositoryRef, commit: string) {
		return this.json<{ sha: string; tree: { sha: string } }>(
			repoPath(repository, `/git/commits/${validateCommit(commit)}`)
		);
	}

	private async getTree(repository: GitRepositoryRef, tree: string) {
		const result = await this.json<{ sha: string; tree: GitTreeEntry[]; truncated: boolean }>(
			repoPath(repository, `/git/trees/${validateCommit(tree)}?recursive=1`)
		);
		if (result.truncated) {
			throw new GitSourceError('Repository tree is too large for a safe recursive comparison.', 'ARCHIVE_TOO_LARGE', 413);
		}
		return result;
	}

	private async compare(input: { repository: GitRepositoryRef; commit: string; files: GitWorkspaceFile[] }) {
		const repository = repositoryRef(input.repository);
		const commit = validateCommit(input.commit);
		const parent = await this.getCommit(repository, commit);
		const baseTree = await this.getTree(repository, parent.tree.sha);
		return { parent, changes: await diffGitSource(baseTree.tree, input.files) };
	}

	/** Return the changes that a push at this exact base commit would make. */
	async diff(input: { repository: GitRepositoryRef; commit: string; files: GitWorkspaceFile[] }) {
		return (await this.compare(input)).changes;
	}

	/** Download and validate one exact commit without extracting it in a sandbox. */
	async cloneCommit(input: GitRepositoryRef, commit: string) {
		const ref = repositoryRef(input);
		const sha = validateCommit(commit);
		const response = await this.raw(repoPath(ref, `/tarball/${sha}`));
		if (!response.ok) await this.error(response);
		const archive = await readLimitedResponse(
			response,
			DEFAULT_ARCHIVE_LIMITS.compressedBytes,
			'GitHub repository archive'
		);
		return parseGzipTarArchive(archive, { stripComponents: 1 });
	}

	/** Download and validate the current branch head. */
	async clone(input: GitRepositoryRef) {
		const ref = repositoryRef(input);
		const commit = await this.getBranch(ref);
		const files = await this.cloneCommit(ref, commit);
		return { commit, files };
	}

	/**
	 * Create a commit whose parent is expectedHead, then update the branch only
	 * if GitHub accepts a fast-forward. A concurrent remote update therefore
	 * cannot be overwritten by this operation.
	 */
	async push(input: {
		repository: GitRepositoryRef;
		expectedHead: string;
		message: string;
		author: { name: string; email: string };
		files: GitWorkspaceFile[];
	}): Promise<GitPushResult> {
		const repository = repositoryRef(input.repository);
		const expectedHead = validateCommit(input.expectedHead);
		const message = validateCommitMessage(input.message);
		if (!input.author.name.trim() || !input.author.email.includes('@')) {
			throw new GitSourceError('A name and valid email are required for the Git commit author.', 'API_ERROR');
		}

		const remoteHead = await this.getBranch(repository);
		if (remoteHead !== expectedHead) {
			throw new GitSourceError(
				`Remote branch moved from ${expectedHead.slice(0, 12)} to ${remoteHead.slice(0, 12)}. Pull and resolve the changes before pushing.`,
				'REMOTE_CHANGED',
				409
			);
		}
		const { parent, changes } = await this.compare({ repository, commit: expectedHead, files: input.files });
		if (!changes.length) return { commit: expectedHead, changed: false, changeCount: 0 };

		const blobShas = new Map<string, string>();
		let cursor = 0;
		const workers = Array.from({ length: Math.min(4, changes.length) }, async () => {
			while (cursor < changes.length) {
				const change = changes[cursor++];
				if (!change.data) continue;
				const blob = await this.json<{ sha: string }>(repoPath(repository, '/git/blobs'), {
					method: 'POST',
					body: JSON.stringify({ content: base64(change.data), encoding: 'base64' })
				});
				blobShas.set(change.path, validateCommit(blob.sha));
			}
		});
		await Promise.all(workers);

		const tree = await this.json<{ sha: string }>(repoPath(repository, '/git/trees'), {
			method: 'POST',
			body: JSON.stringify({
				base_tree: parent.tree.sha,
				tree: changes.map((change) => ({
					path: change.path,
					mode: change.mode,
					type: 'blob',
					sha: change.data ? blobShas.get(change.path) : null
				}))
			})
		});
		const author = { name: input.author.name.trim(), email: input.author.email.trim() };
		const created = await this.json<{ sha: string }>(repoPath(repository, '/git/commits'), {
			method: 'POST',
			body: JSON.stringify({
				message,
				tree: validateCommit(tree.sha),
				parents: [expectedHead],
				author,
				committer: author
			})
		});
		const commit = validateCommit(created.sha);
		try {
			await this.json(repoPath(repository, `/git/refs/heads/${encodeURIComponent(repository.branch)}`), {
				method: 'PATCH',
				body: JSON.stringify({ sha: commit, force: false })
			});
		} catch (error) {
			if (error instanceof GitSourceError && (error.status === 409 || error.status === 422)) {
				throw new GitSourceError(
					`GitHub did not advance ${repository.branch}; it may have moved or be protected. Pull before retrying. ${error.message}`,
					'REMOTE_CHANGED',
					409
				);
			}
			throw error;
		}
		return { commit, changed: true, changeCount: changes.length };
	}
}
