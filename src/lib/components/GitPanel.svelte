<script lang="ts">
	import { onMount } from 'svelte';
	import { authClient } from '$lib/auth-client';

	type RepositoryStatus = {
		owner: string;
		repo: string;
		branch: string;
		baseCommit: string | null;
		remoteCommit: string | null;
		deployedCommit: string | null;
		workspaceSyncRequired: boolean;
	};
	type GitStatus = {
		configured: boolean;
		accountLinked: boolean;
		connection: { username: string } | null;
		repository: RepositoryStatus | null;
	};
	type RepositorySummary = {
		owner: string;
		name: string;
		fullName: string;
		defaultBranch: string;
		private: boolean;
	};
	type ActionBody = {
		error?: string;
		code?: string;
		commit?: string;
		checkpointWarning?: string | null;
		result?: { changed: boolean; commit: string };
		repository?: { branch: string } | null;
		repositories?: RepositorySummary[];
	};

	let {
		appId,
		role,
		sandboxEnabled
	}: { appId: string; role: 'head_chef' | 'chef'; sandboxEnabled: boolean } = $props();
	let status = $state<GitStatus | null>(null);
	let busy = $state(false);
	let error = $state('');
	let errorCode = $state('');
	let notice = $state('');
	let warning = $state('');
	let repositories = $state<RepositorySummary[]>([]);
	let selectedFullName = $state('');
	let owner = $state('');
	let repo = $state('');
	let branch = $state('main');
	let showCreate = $state(false);
	let newName = $state('');
	let newDescription = $state('');
	let isPrivate = $state(true);
	let commitMessage = $state('');
	let endpoint = $derived(`/api/kitchen/${appId}/git`);

	onMount(() => {
		void loadStatus();
	});

	function short(value: string | null) {
		return value ? value.slice(0, 12) : '—';
	}

	async function loadStatus() {
		busy = true;
		try {
			const response = await fetch(endpoint);
			const body = (await response.json()) as GitStatus & { error?: string };
			if (!response.ok) throw new Error(body.error ?? 'Could not load Git status.');
			status = body;
			error = '';
			errorCode = '';
		} catch (cause) {
			error = cause instanceof Error ? cause.message : String(cause);
		} finally {
			busy = false;
		}
	}

	async function runAction(action: string, payload: Record<string, unknown> = {}) {
		busy = true;
		error = '';
		errorCode = '';
		notice = '';
		warning = '';
		try {
			const response = await fetch(endpoint, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ action, ...payload })
			});
			const body = (await response.json()) as ActionBody;
			if (!response.ok) {
				errorCode = body.code ?? 'API_ERROR';
				throw new Error(body.error ?? 'Git operation failed.');
			}
			notice = action === 'push'
				? body.result?.changed
					? `Pushed ${short(body.result?.commit ?? null)} to ${body.repository?.branch ?? 'the branch'}.`
					: 'No source changes to push.'
				: action === 'clone'
					? `Cloned ${short(body.commit ?? null)} into the workspace.`
					: action === 'pull'
						? `Workspace updated to ${short(body.commit ?? null)}.`
						: action === 'unlink'
							? 'Repository link removed. Workspace files were not changed.'
							: 'Git operation completed.';
			warning = body.checkpointWarning ?? '';
			await loadStatus();
			return body;
		} catch (cause) {
			error = cause instanceof Error ? cause.message : String(cause);
			return null;
		} finally {
			busy = false;
		}
	}

	async function connectGitHub() {
		busy = true;
		error = '';
		try {
			const { error: authError } = await authClient.linkSocial({
				provider: 'github',
				scopes: ['repo'],
				callbackURL: window.location.href,
				errorCallbackURL: window.location.href
			});
			if (authError) error = authError.message ?? 'Could not connect GitHub.';
		} catch (cause) {
			error = cause instanceof Error ? cause.message : String(cause);
		} finally {
			busy = false;
		}
	}

	function selectRepository(summary: RepositorySummary) {
		selectedFullName = summary.fullName;
		owner = summary.owner;
		repo = summary.name;
		branch = summary.defaultBranch;
	}

	async function loadRepositories() {
		const body = await runAction('repositories');
		if (!body) return;
		repositories = body.repositories ?? [];
		if (repositories.length) selectRepository(repositories[0]);
	}

	async function cloneRepository() {
		if (!confirm('Clone this repository and replace the current workspace? Uncommitted files will be replaced.')) return;
		await runAction('clone', { replaceWorkspace: true });
	}

	async function pullRepository() {
		const result = await runAction('pull', { discardChanges: false });
		if (!result && errorCode === 'WORKSPACE_DIRTY' && role === 'head_chef') {
			if (confirm('Pull would overwrite uncommitted workspace changes. Discard those changes and pull?')) {
				await runAction('pull', { discardChanges: true });
			}
		}
	}

	async function pushRepository() {
		if (!commitMessage.trim()) {
			error = 'Enter a commit message.';
			return;
		}
		const result = await runAction('push', { message: commitMessage });
		if (result) commitMessage = '';
	}

	async function unlinkRepository() {
		if (!confirm('Unlink this repository? Workspace files and R2 checkpoints will be kept.')) return;
		const result = await runAction('unlink');
		if (result) {
			warning = sandboxEnabled
				? 'Restart the sandbox before switching back to snapshot mode.'
				: 'Repository link removed. The disabled workspace was not changed.';
		}
	}

	async function restartSandbox() {
		if (!confirm('Restart the sandbox? The platform will save an R2 recovery checkpoint first. Git source and history are not affected.')) return;
		busy = true;
		error = '';
		try {
			const response = await fetch(`/api/kitchen/${appId}`, { method: 'DELETE' });
			if (!response.ok) throw new Error(await response.text());
			window.location.reload();
		} catch (cause) {
			error = cause instanceof Error ? cause.message : String(cause);
			busy = false;
		}
	}
</script>

<div class="space-y-2 rounded-md border border-slate-200 bg-white p-2 text-[11px] text-slate-600" data-testid="git-panel">
	{#if error}<p class="text-red-600" role="alert">{error}{errorCode ? ` (${errorCode})` : ''}</p>{/if}
	{#if errorCode === 'RESTART_REQUIRED' && sandboxEnabled}
		<button type="button" data-testid="git-restart" disabled={busy} onclick={restartSandbox} class="rounded bg-amber-700 px-2 py-1 text-white disabled:opacity-50">Restart sandbox for Git mode</button>
	{/if}
	{#if notice}<p class="text-emerald-700">{notice}</p>{/if}
	{#if warning}<p class="text-amber-700">{warning}</p>{/if}
	{#if busy}<p class="text-slate-400">Working…</p>{/if}

	{#if status && !status.configured}
		<p>GitHub OAuth is not configured on this Vibe Kitchen instance. An administrator must add the OAuth client credentials.</p>
	{:else if status && !status.connection}
		{#if status.accountLinked}
			<p>Your GitHub account is linked. Refresh its public profile metadata to finish setup.</p>
			<button type="button" disabled={busy} onclick={() => runAction('syncConnection')} class="rounded bg-slate-800 px-2 py-1 text-white disabled:opacity-50">Finish GitHub setup</button>
		{:else}
			<p>Connect GitHub to clone, pull, and push repositories. OAuth tokens stay encrypted on the server.</p>
			<button type="button" data-testid="git-connect" disabled={busy} onclick={connectGitHub} class="rounded bg-slate-800 px-2 py-1 text-white disabled:opacity-50">Connect GitHub</button>
		{/if}
	{:else if status?.connection}
		<div class="flex items-center justify-between gap-2">
			<span>GitHub: <strong>@{status.connection.username}</strong></span>
			<button type="button" disabled={busy} onclick={() => runAction('syncConnection')} class="text-blue-700 underline">Refresh</button>
		</div>
	{/if}

	{#if status?.repository}
		{@const repository = status.repository}
		<div class="space-y-1 rounded border border-slate-100 p-2" data-testid="git-status">
			<p class="break-all font-medium text-slate-800">{repository.owner}/{repository.repo} <span class="text-slate-400">@{repository.branch}</span></p>
			<p>Workspace: <code>{short(repository.baseCommit)}</code></p>
			<p>Remote: <code>{short(repository.remoteCommit)}</code></p>
			<p>Deployed: <code>{short(repository.deployedCommit)}</code></p>
			{#if repository.workspaceSyncRequired}<p class="text-amber-700">Linked but not cloned yet.</p>{/if}
		</div>
		{#if !sandboxEnabled}
			<p data-testid="git-workspace-disabled" class="rounded bg-slate-50 p-2 text-slate-500">
				Coding workspace is off. Repository metadata, linking, and exact-commit deployment stay available; clone, pull, and push require the workspace.
			</p>
		{:else}
			{#if !repository.baseCommit && role === 'head_chef'}
				<button type="button" data-testid="git-clone" disabled={busy} onclick={cloneRepository} class="w-full rounded bg-blue-700 px-2 py-1 text-white disabled:opacity-50">Clone and replace workspace</button>
			{/if}
			{#if repository.baseCommit}
				<button type="button" data-testid="git-pull" disabled={busy} onclick={pullRepository} class="w-full rounded border border-slate-300 px-2 py-1 hover:bg-slate-50 disabled:opacity-50">Pull latest</button>
				<form class="space-y-1" onsubmit={(event) => { event.preventDefault(); void pushRepository(); }}>
					<label class="block" for="git-commit-message">Commit message</label>
					<textarea id="git-commit-message" data-testid="git-message" bind:value={commitMessage} rows="2" class="w-full rounded border border-slate-200 px-1.5 py-1" placeholder="Describe this change"></textarea>
					<button type="submit" data-testid="git-push" disabled={busy || !commitMessage.trim()} class="w-full rounded bg-slate-800 px-2 py-1 text-white disabled:opacity-50">Push to GitHub</button>
				</form>
			{/if}
		{/if}
		{#if role === 'head_chef'}
			<button type="button" disabled={busy} onclick={unlinkRepository} class="text-red-700 underline">Unlink repository</button>
		{/if}
	{:else if status?.connection && role === 'head_chef'}
		<div class="space-y-2 border-t border-slate-100 pt-2">
			<button type="button" disabled={busy} onclick={loadRepositories} class="text-blue-700 underline">Load my repositories</button>
			{#if repositories.length}
				<label class="block">Repository
					<select class="mt-1 w-full rounded border border-slate-200 px-1 py-1" value={selectedFullName} onchange={(event) => {
						const selected = repositories.find((candidate) => candidate.fullName === event.currentTarget.value);
						if (selected) selectRepository(selected);
					}}>
						{#each repositories as repository (repository.fullName)}
							<option value={repository.fullName}>{repository.fullName}{repository.private ? ' (private)' : ''}</option>
						{/each}
					</select>
				</label>
			{/if}
			<form class="space-y-1" onsubmit={(event) => { event.preventDefault(); void runAction('link', { owner, repo, branch }); }}>
				<label class="block">Owner<input bind:value={owner} required class="mt-1 w-full rounded border border-slate-200 px-1.5 py-1" placeholder="octocat" /></label>
				<label class="block">Repository<input bind:value={repo} required class="mt-1 w-full rounded border border-slate-200 px-1.5 py-1" placeholder="language-lab" /></label>
				<label class="block">Branch<input bind:value={branch} required class="mt-1 w-full rounded border border-slate-200 px-1.5 py-1" placeholder="main" /></label>
				<button type="submit" disabled={busy || !owner.trim() || !repo.trim() || !branch.trim()} class="w-full rounded bg-slate-800 px-2 py-1 text-white disabled:opacity-50">Link repository</button>
			</form>
			<button type="button" disabled={busy} onclick={() => (showCreate = !showCreate)} class="text-blue-700 underline">{showCreate ? 'Cancel' : 'Create a new private repository'}</button>
			{#if showCreate}
				<form class="space-y-1 rounded border border-slate-100 p-2" onsubmit={(event) => { event.preventDefault(); void runAction('create', { name: newName, description: newDescription, private: isPrivate }); }}>
					<label class="block">Name<input bind:value={newName} required class="mt-1 w-full rounded border border-slate-200 px-1.5 py-1" /></label>
					<label class="block">Description<input bind:value={newDescription} class="mt-1 w-full rounded border border-slate-200 px-1.5 py-1" /></label>
					<label class="flex items-center gap-1.5"><input type="checkbox" bind:checked={isPrivate} /> Private</label>
					<button type="submit" disabled={busy || !newName.trim()} class="w-full rounded bg-slate-800 px-2 py-1 text-white disabled:opacity-50">Create and link</button>
				</form>
			{/if}
		</div>
	{:else if status?.connection}
		<p>Ask a Head Chef to link a repository for this App.</p>
	{/if}
</div>
