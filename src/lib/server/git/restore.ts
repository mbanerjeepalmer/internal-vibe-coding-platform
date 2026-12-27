import { serializeGzipTarArchive } from './archive.ts';
import type { GitWorkspaceFile } from './model.ts';

/** Select an R2 checkpoint only at the same base, otherwise restore exact Git source. */
export async function restoreGitWorkspace(input: {
	baseCommit: string | null;
	checkpointCommit: string | null;
	loadCheckpoint: () => Promise<Uint8Array | null>;
	loadCommit: (commit: string) => Promise<GitWorkspaceFile[]>;
}) {
	if (!input.baseCommit) return null;
	if (input.checkpointCommit === input.baseCommit) {
		const checkpoint = await input.loadCheckpoint();
		if (checkpoint) return checkpoint;
	}
	const files = await input.loadCommit(input.baseCommit);
	return serializeGzipTarArchive(files);
}
