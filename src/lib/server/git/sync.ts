import type { AppRepository } from './control-plane.ts';
import type { GitHubClient, GitPushResult } from './github.ts';
import { GitSourceError, type GitWorkspaceFile } from './model.ts';
import { exportWorkspace, replaceWorkspace } from './workspace.ts';
import type { SandboxProvider, SandboxStartOptions } from '../opencode/sandbox.ts';

export type GitSyncStore = {
	getRepository(): Promise<AppRepository | null>;
	markSynced(expectedBase: string | null, newHead: string): Promise<boolean>;
	checkpoint(provider: SandboxProvider): Promise<string | null>;
};

type SyncInput = {
	appId: string;
	repository: AppRepository;
	client: Pick<GitHubClient, 'clone' | 'diff' | 'push'>;
	provider: SandboxProvider;
	options: SandboxStartOptions;
	store: GitSyncStore;
};

function baseCommit(repository: AppRepository) {
	if (!repository.baseCommit) {
		throw new GitSourceError('Clone the repository into the workspace before pull or push.', 'SYNC_REQUIRED', 409);
	}
	return repository.baseCommit;
}

async function updatedRepository(store: GitSyncStore) {
	return store.getRepository();
}

async function replaceAndMarkSynced(
	input: SyncInput,
	cloned: { commit: string; files: GitWorkspaceFile[] },
	previousFiles: GitWorkspaceFile[]
) {
	const expectedBase = input.repository.baseCommit;
	await replaceWorkspace(input.provider, input.appId, cloned.files, input.options);
	try {
		if (await input.store.markSynced(expectedBase, cloned.commit)) return;
	} catch {
		// A failed response may arrive after D1 has committed the update.
	}
	const current = await input.store.getRepository().catch(() => null);
	const sameLink = current &&
		current.createdAt === input.repository.createdAt &&
		current.owner === input.repository.owner &&
		current.name === input.repository.name &&
		current.branch === input.repository.branch;
	if (sameLink && current.baseCommit === cloned.commit) return;
	if (sameLink && current.baseCommit === expectedBase) {
		try {
			await replaceWorkspace(input.provider, input.appId, previousFiles, input.options);
		} catch {
			throw new GitSourceError('Saving the Git base and restoring the previous workspace both failed. Check the workspace before syncing again.', 'API_ERROR', 500);
		}
		throw new GitSourceError('Saving the Git base failed. The previous workspace source was restored.', 'REMOTE_CHANGED', 409);
	}
	throw new GitSourceError('The Git base could not be confirmed after replacing source. Check the repository and workspace before syncing again.', 'REMOTE_CHANGED', 409);
}

export async function cloneWorkspace(
	input: SyncInput & { replaceWorkspace: boolean }
): Promise<{ commit: string; repository: AppRepository | null; checkpointWarning: string | null }> {
	if (input.repository.baseCommit) {
		throw new GitSourceError('This repository is already cloned. Use pull to update the workspace.', 'API_ERROR', 409);
	}
	if (!input.replaceWorkspace) {
		throw new GitSourceError(
			'Initial clone replaces the current workspace. Confirm with replaceWorkspace=true.',
			'WORKSPACE_DIRTY',
			409
		);
	}
	const cloned = await input.client.clone(input.repository);
	const previousFiles = await exportWorkspace(input.provider, input.appId);
	await replaceAndMarkSynced(input, cloned, previousFiles);
	return {
		commit: cloned.commit,
		repository: await updatedRepository(input.store),
		checkpointWarning: await input.store.checkpoint(input.provider)
	};
}

export async function pullWorkspace(
	input: SyncInput & { discardChanges: boolean; canDiscard: boolean }
): Promise<{
	commit: string;
	discardedChanges: number;
	repository: AppRepository | null;
	checkpointWarning: string | null;
}> {
	const expectedBase = baseCommit(input.repository);
	const workspaceFiles = await exportWorkspace(input.provider, input.appId);
	const localChanges = await input.client.diff({ repository: input.repository, commit: expectedBase, files: workspaceFiles });
	if (localChanges.length && !input.discardChanges) {
		throw new GitSourceError(
			`Pull would overwrite ${localChanges.length} uncommitted workspace change(s). Push them or confirm discardChanges=true.`,
			'WORKSPACE_DIRTY',
			409
		);
	}
	if (localChanges.length && !input.canDiscard) {
		throw new GitSourceError('Only a Head Chef can discard uncommitted workspace changes.', 'UNAUTHORIZED', 403);
	}
	const cloned = await input.client.clone(input.repository);
	await replaceAndMarkSynced(input, cloned, workspaceFiles);
	return {
		commit: cloned.commit,
		discardedChanges: localChanges.length,
		repository: await updatedRepository(input.store),
		checkpointWarning: await input.store.checkpoint(input.provider)
	};
}

export async function pushWorkspace(
	input: SyncInput & { message: string; author: { name: string; email: string } }
): Promise<{ result: GitPushResult; repository: AppRepository | null; checkpointWarning: string | null }> {
	const expectedBase = baseCommit(input.repository);
	const workspaceFiles = await exportWorkspace(input.provider, input.appId);
	const result = await input.client.push({
		repository: input.repository,
		expectedHead: expectedBase,
		message: input.message,
		author: input.author,
		files: workspaceFiles
	});
	if (!(await input.store.markSynced(expectedBase, result.commit))) {
		throw new GitSourceError(
			`GitHub accepted commit ${result.commit.slice(0, 12)}, but another sync changed the local metadata. Pull before any further push.`,
			'REMOTE_CHANGED',
			409
		);
	}
	return {
		result,
		repository: await updatedRepository(input.store),
		checkpointWarning: await input.store.checkpoint(input.provider)
	};
}
