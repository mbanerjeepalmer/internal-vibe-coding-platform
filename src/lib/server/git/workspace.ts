import { parseGzipTarArchive, serializeGzipTarArchive } from './archive.ts';
import { GitSourceError, type GitWorkspaceFile } from './model.ts';
import type { SandboxProvider, SandboxStartOptions } from '../opencode/sandbox.ts';

export async function exportWorkspace(provider: SandboxProvider, appId: string): Promise<GitWorkspaceFile[]> {
	const archive = await provider.exportSource(appId);
	return parseGzipTarArchive(archive);
}

export async function replaceWorkspace(
	provider: SandboxProvider,
	appId: string,
	files: GitWorkspaceFile[],
	options: SandboxStartOptions
) {
	if (!provider.replaceSourceFromArchive) {
		throw new GitSourceError('This sandbox provider does not support Git workspace replacement yet.', 'API_ERROR', 501);
	}
	const archive = await serializeGzipTarArchive(files);
	await provider.replaceSourceFromArchive(appId, archive, options);
}
