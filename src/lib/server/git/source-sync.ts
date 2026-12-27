import { gitBlobSha } from './archive.ts';
import {
	GitSourceError,
	isExcludedSourcePath,
	isSensitiveSourcePath,
	validateGitPath,
	type GitChange,
	type GitTreeEntry,
	type GitWorkspaceFile
} from './model.ts';

function baseMode(mode: string, path: string): GitWorkspaceFile['mode'] {
	if (mode === '120000') {
		throw new GitSourceError(`Symbolic links are not supported yet: ${path}`, 'UNSUPPORTED_FILE');
	}
	if (mode !== '100644' && mode !== '100755') {
		throw new GitSourceError(`Unsupported Git file mode ${mode} at ${path}.`, 'UNSUPPORTED_FILE');
	}
	return mode;
}

/**
 * Compare a recursive Git tree with an exported workspace. Paths omitted by the
 * sandbox exporter are ignored on both sides, so a push cannot delete tracked
 * dependencies, build output, or environment files merely because they were
 * not present in the export.
 */
export async function diffGitSource(
	baseEntries: GitTreeEntry[],
	workspaceFiles: GitWorkspaceFile[]
): Promise<GitChange[]> {
	const base = new Map<string, { sha: string; mode: GitWorkspaceFile['mode'] }>();
	for (const entry of baseEntries) {
		if (isExcludedSourcePath(entry.path)) continue;
		const path = validateGitPath(entry.path);
		if (entry.type === 'tree') continue;
		if (entry.type === 'commit') {
			throw new GitSourceError(`Git submodules are not supported yet: ${path}`, 'UNSUPPORTED_FILE');
		}
		if (entry.type !== 'blob' || !entry.sha) {
			throw new GitSourceError(`Unsupported Git tree entry at ${path}.`, 'UNSUPPORTED_FILE');
		}
		base.set(path, { sha: entry.sha, mode: baseMode(entry.mode, path) });
	}

	const seen = new Set<string>();
	const changes: GitChange[] = [];
	for (const file of workspaceFiles) {
		const path = validateGitPath(file.path);
		if (isSensitiveSourcePath(path)) {
			throw new GitSourceError(`Refusing to push sensitive environment file: ${path}`, 'UNSUPPORTED_FILE');
		}
		if (isExcludedSourcePath(path)) continue;
		if (seen.has(path)) throw new GitSourceError(`Duplicate workspace path: ${path}`, 'INVALID_ARCHIVE');
		seen.add(path);
		const sha = await gitBlobSha(file.data);
		const previous = base.get(path);
		if (!previous || previous.sha !== sha || previous.mode !== file.mode) {
			changes.push({ path, mode: file.mode, data: file.data });
		}
	}

	for (const [path, previous] of base) {
		if (!seen.has(path)) changes.push({ path, mode: previous.mode, data: null });
	}
	return changes.sort((left, right) => left.path.localeCompare(right.path));
}
