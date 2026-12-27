export type GitRepositoryRef = {
	owner: string;
	repo: string;
	branch: string;
};

export type GitFileMode = '100644' | '100755';

export type GitWorkspaceFile = {
	path: string;
	data: Uint8Array;
	mode: GitFileMode;
};

export type GitTreeEntry = {
	path: string;
	mode: string;
	type: string;
	sha: string | null;
};

export type GitChange = {
	path: string;
	mode: GitFileMode;
	/** Null means delete this path from the base tree. */
	data: Uint8Array | null;
};

export type GitSourceErrorCode =
	| 'INVALID_REPOSITORY'
	| 'INVALID_BRANCH'
	| 'INVALID_COMMIT'
	| 'INVALID_ARCHIVE'
	| 'ARCHIVE_TOO_LARGE'
	| 'UNSUPPORTED_FILE'
	| 'REMOTE_CHANGED'
	| 'WORKSPACE_DIRTY'
	| 'SYNC_REQUIRED'
	| 'RESTART_REQUIRED'
	| 'NOT_FOUND'
	| 'UNAUTHORIZED'
	| 'API_ERROR';

export class GitSourceError extends Error {
	readonly code: GitSourceErrorCode;
	readonly status: number;

	constructor(message: string, code: GitSourceErrorCode = 'API_ERROR', status = 400) {
		super(message);
		this.name = 'GitSourceError';
		this.code = code;
		this.status = status;
	}
}

const ownerPattern = /^[a-z0-9](?:[a-z0-9-]{0,38})$/i;
const repoPattern = /^[a-z0-9_.-]{1,100}$/i;
const commitPattern = /^[0-9a-f]{40}$/i;

export function normalizeRepositoryPart(value: string, kind: 'owner' | 'repo') {
	const trimmed = value.trim();
	const normalized = kind === 'repo' ? trimmed.replace(/\.git$/i, '') : trimmed;
	const pattern = kind === 'owner' ? ownerPattern : repoPattern;
	if (!pattern.test(normalized) || normalized === '.' || normalized === '..') {
		throw new GitSourceError(`Invalid GitHub ${kind}.`, 'INVALID_REPOSITORY');
	}
	return normalized;
}

/** Accepts owner/repo or an HTTPS github.com URL, never a credential-bearing URL. */
export function parseRepository(input: string): { owner: string; repo: string } {
	const trimmed = input.trim();
	let owner: string;
	let repo: string;
	if (trimmed.includes('://')) {
		let url: URL;
		try {
			url = new URL(trimmed);
		} catch {
			throw new GitSourceError('Invalid GitHub repository URL.', 'INVALID_REPOSITORY');
		}
		if (
			url.protocol !== 'https:' ||
			url.hostname.toLowerCase() !== 'github.com' ||
			url.username ||
			url.password ||
			url.search ||
			url.hash
		) {
			throw new GitSourceError('Use a plain https://github.com/owner/repo URL.', 'INVALID_REPOSITORY');
		}
		const parts = url.pathname.split('/').filter(Boolean);
		if (parts.length !== 2) {
			throw new GitSourceError('Use a repository URL in the form https://github.com/owner/repo.', 'INVALID_REPOSITORY');
		}
		[owner, repo] = parts;
	} else {
		const parts = trimmed.split('/');
		if (parts.length !== 2) {
			throw new GitSourceError('Use a repository in the form owner/repo.', 'INVALID_REPOSITORY');
		}
		[owner, repo] = parts;
	}
	return {
		owner: normalizeRepositoryPart(owner, 'owner'),
		repo: normalizeRepositoryPart(repo, 'repo')
	};
}

/** Conservative validation for branch names accepted by the platform UI/API. */
export function validateBranch(input: string) {
	const branch = input.trim();
	if (
		!branch ||
		branch.length > 200 ||
		branch.startsWith('/') ||
		branch.endsWith('/') ||
		branch.startsWith('-') ||
		branch.includes('//') ||
		branch.includes('..') ||
		branch.includes('@{') ||
		branch.endsWith('.lock') ||
		!/^[a-z0-9._/-]+$/i.test(branch) ||
		branch.split('/').some((part) => !part || part.startsWith('.'))
	) {
		throw new GitSourceError(
			'Branch names may contain letters, numbers, dots, underscores, slashes, and hyphens.',
			'INVALID_BRANCH'
		);
	}
	return branch;
}

export function validateCommit(input: string) {
	const commit = input.trim().toLowerCase();
	if (!commitPattern.test(commit)) {
		throw new GitSourceError('Expected a full 40-character Git commit SHA.', 'INVALID_COMMIT');
	}
	return commit;
}

export function repositoryRef(input: { owner: string; repo: string; branch: string }): GitRepositoryRef {
	const { owner, repo } = parseRepository(`${input.owner}/${input.repo}`);
	return { owner, repo, branch: validateBranch(input.branch) };
}

/**
 * Returns a canonical relative path or rejects it. Backslashes are rejected so
 * POSIX and Windows workspaces cannot interpret the same entry differently.
 */
export function validateGitPath(input: string) {
	if (!input || input.length > 1024 || input.includes('\0') || input.includes('\\') || input.startsWith('/')) {
		throw new GitSourceError('Unsafe path in Git archive.', 'INVALID_ARCHIVE');
	}
	const parts = input.split('/').filter((part) => part && part !== '.');
	if (!parts.length || parts.some((part) => part === '..')) {
		throw new GitSourceError('Unsafe path in Git archive.', 'INVALID_ARCHIVE');
	}
	if (parts.some((part) => part === '.git')) {
		throw new GitSourceError('Git metadata cannot be imported as workspace source.', 'UNSUPPORTED_FILE');
	}
	return parts.join('/');
}

export function isSensitiveSourcePath(path: string) {
	return path
		.split('/')
		.some((part) => part === '.dev.vars' || part.startsWith('.dev.vars.') || part === '.env' || part.startsWith('.env.'));
}

/** Dependency/build directories excluded by the existing sandbox exporter. */
export function isExcludedSourcePath(path: string) {
	if (path === '.wrangler.vibe.jsonc' || path.endsWith('/.wrangler.vibe.jsonc')) return true;
	const excludedDirectories = new Set([
		'node_modules',
		'.git',
		'.wrangler',
		'dist',
		'build',
		'.svelte-kit',
		'.next',
		'.turbo',
		'.cache'
	]);
	return path.split('/').some((part) => excludedDirectories.has(part)) || isSensitiveSourcePath(path);
}

export function validateCommitMessage(input: string) {
	const message = input.trim();
	if (!message || message.length > 10_000) {
		throw new GitSourceError('Enter a commit message between 1 and 10,000 characters.', 'API_ERROR');
	}
	return message;
}
