<script lang="ts">
	let { appId }: { appId: string } = $props();
	let repositories = $state<Array<{ fullName: string; private: boolean; defaultBranch: string }> | null>(null);
	let branches = $state<Array<{ name: string }> | null>(null);
	let selected = $state('');
	let branch = $state('');
	let imported = $state('');
	let busy = $state(false);
	let message = $state('');
	let more = $state(false);
	let repoPage = $state(1);
	let branchPage = $state(1);
	let targetBranch = $state('');
	let prTitle = $state('');
	let prBody = $state('');
	let newBranch = $state('');
	let createdBranch = $state('');
	let pullRequest = $state<{ url: string; number: number } | null>(null);
	type WorkspaceReview = {repository:string;branch:string;remoteChanged:boolean;reviewHash:string;changes:Array<{path:string;kind:string}>;files:Array<{path:string;content:string|null}>};
	let workspace = $state<WorkspaceReview | null>(null);
	let commitMessage = $state('');
	let reviewed = $state(false);
	let publishResult = $state('');
	function readableFile(content:string | null):string {
		if (content === null) return '(deleted)';
		try {
			const bytes = Uint8Array.from(atob(content), c => c.charCodeAt(0));
			if (bytes.includes(0)) return '(binary file: inspect separately before publishing)';
			return new TextDecoder('utf-8', {fatal:true}).decode(bytes);
		} catch { return '(binary file: inspect separately before publishing)'; }
	}
	async function inspectWorkspace() {
		busy = true; message = ''; workspace = null; reviewed = false; publishResult = '';
		try {
			const response = await fetch(`/api/kitchen/${appId}/github/workspace`);
			const result = await response.json() as WorkspaceReview & {message?:string};
			if (!response.ok) throw new Error(result.message ?? 'Could not compare the workspace.');
			workspace = result;
		} catch (error) { message = error instanceof Error ? error.message : 'Could not compare the workspace.'; }
		finally { busy = false; }
	}
	async function publishWorkspace() {
		if (!workspace || !reviewed || workspace.remoteChanged || !commitMessage.trim()) return;
		busy = true; message = ''; publishResult = '';
		try {
			const response = await fetch(`/api/kitchen/${appId}/github/workspace`, {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({reviewHash:workspace.reviewHash,message:commitMessage})});
			const result = await response.json() as {message?:string;sha?:string;published?:boolean};
			if (!response.ok) throw new Error(result.message ?? 'GitHub publish failed.');
			publishResult = `${result.message ?? 'Published.'}${result.sha ? ` Commit ${result.sha}.` : ''}`;
			workspace = null; reviewed = false;
		} catch (error) { message = error instanceof Error ? error.message : 'GitHub publish failed.'; }
		finally { busy = false; }
	}
	async function createBranch() {
		busy = true; message = ''; createdBranch = '';
		try {
			const response = await fetch(`/api/kitchen/${appId}/github/branch`, {
				method: 'POST', headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ repository: selected, base: branch, name: newBranch })
			});
			const result = await response.json() as { message?: string; name?: string; sha?: string };
			if (!response.ok || !result.name || !result.sha) throw new Error(result.message ?? 'Could not create branch.');
			createdBranch = `Created ${result.name} at ${result.sha}. This does not change the workspace.`;
		} catch (error) { message = error instanceof Error ? error.message : 'Could not create branch.'; }
		finally { busy = false; }
	}
	async function createPullRequest() {
		busy = true; message = ''; pullRequest = null;
		try {
			const response = await fetch(`/api/kitchen/${appId}/github/pull-request`, {
				method: 'POST', headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ repository: selected, head: branch, base: targetBranch, title: prTitle, body: prBody })
			});
			const result = await response.json() as { message?: string; url?: string; number?: number };
			if (!response.ok || !result.url || !result.number) throw new Error(result.message ?? 'Could not create pull request.');
			pullRequest = { url: result.url, number: result.number };
		} catch (error) { message = error instanceof Error ? error.message : 'Could not create pull request.'; }
		finally { busy = false; }
	}
	async function importContent() {
		if (!selected || !branch) return;
		busy = true; message = ''; imported = '';
		try {
			const response = await fetch(`/api/kitchen/${appId}/github/import`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ repository: selected, branch }) });
			const result = await response.json() as { message?: string; directory?: string; commit?: string; saved?: boolean };
			if (!response.ok) throw new Error(result.message ?? 'Import failed.');
			imported = `Imported ${selected} at ${result.commit} into ${result.directory}. ${result.saved ? 'Source snapshot saved.' : result.message ?? 'Source snapshot failed.'}`;
		} catch (error) { message = error instanceof Error ? error.message : 'Import failed.'; }
		finally { busy = false; }
	}
	async function load(repository?: string, page = 1) {
		busy = true;
		message = '';
		try {
			const query = `?page=${page}${repository ? `&repository=${encodeURIComponent(repository)}` : ''}`;
			const response = await fetch(`/api/kitchen/${appId}/github${query}`);
			const result = await response.json() as { message?: string; repositories?: Array<{ fullName: string; private: boolean; defaultBranch: string }>; branches?: Array<{ name: string }>; hasMore?: boolean };
			if (!response.ok) throw new Error(result.message ?? 'GitHub request failed.');
			if (repository) { branches = result.branches ?? []; branchPage = page; branch = ''; }
			else { repositories = result.repositories ?? []; branches = null; selected = ''; branch = ''; repoPage = page; }
			more = result.hasMore ?? false;
		} catch (error) { message = error instanceof Error ? error.message : 'GitHub request failed.'; }
		finally { busy = false; }
	}
</script>

<div class="space-y-2 rounded-md border border-slate-200 bg-white p-2 text-[11px] text-slate-600">
	<p class="font-medium">GitHub connection</p>
	<p>Add a fine-grained GitHub token as the Kitchen secret <strong>GITHUB_TOKEN</strong>, with coding agent access turned off. Grant only the repositories and read permissions needed.</p>
	<button type="button" onclick={() => load()} disabled={busy} class="rounded border px-2 py-1 disabled:opacity-50">Browse repositories</button>
	<button type="button" onclick={inspectWorkspace} disabled={busy} class="rounded border px-2 py-1 disabled:opacity-50">Compare imported workspace</button>
	{#if workspace}
		<p>{workspace.repository} · {workspace.branch}</p>
		{#if workspace.remoteChanged}<p class="text-amber-700">The remote branch has changed since import. Review it before publishing.</p>{/if}
		{#if workspace.changes.length}<ul>{#each workspace.changes as change}<li>{change.kind}: {change.path}</li>{/each}</ul>{:else}<p>No source changes detected.</p>{/if}
		<p>This comparison excludes generated files. Secret-looking filenames are rejected, but content is not automatically checked for credentials. Review each file before publishing.</p>
		{#each workspace.files as file}
			<details><summary>{file.path}</summary><pre class="max-h-48 overflow-auto whitespace-pre-wrap break-all">{readableFile(file.content)}</pre></details>
		{/each}
		{#if workspace.changes.length && !workspace.remoteChanged}
			<label class="block">Commit message <input class="w-full rounded border p-1" bind:value={commitMessage} maxlength="256" disabled={busy} /></label>
			<label class="block"><input type="checkbox" bind:checked={reviewed} disabled={busy} /> I reviewed the changes and checked for secrets, including any binary files.</label>
			<button type="button" onclick={publishWorkspace} disabled={busy || !reviewed || !commitMessage.trim()} class="rounded border px-2 py-1 disabled:opacity-50">Commit and push to GitHub</button>
		{/if}
	{/if}
	{#if publishResult}<p>{publishResult}</p>{/if}
	{#if repositories}
		<label class="block">Repository
			<select class="w-full rounded border p-1" bind:value={selected} disabled={busy} onchange={() => { branches = null; branch = ''; pullRequest = null; targetBranch = repositories?.find((repo) => repo.fullName === selected)?.defaultBranch ?? ''; if (selected) load(selected); }}>
				<option value="">Choose a repository</option>
				{#each repositories as repo (repo.fullName)}<option value={repo.fullName}>{repo.fullName}{repo.private ? ' (private)' : ''}</option>{/each}
			</select>
		</label>
	{/if}
	{#if branches}
		<label class="block">Branch
			<select class="w-full rounded border p-1" bind:value={branch} disabled={busy}>
				<option value="">Choose a branch</option>
				{#each branches as item (item.name)}<option value={item.name}>{item.name}</option>{/each}
			</select>
		</label>
		<button type="button" onclick={importContent} disabled={busy || !branch} class="rounded border px-2 py-1 disabled:opacity-50">Import a copy</button>
		<details>
			<summary class="cursor-pointer">Create a branch on GitHub</summary>
			<p>Starts from the selected remote branch; it does not change the current workspace. The Kitchen token needs repository contents write permission.</p>
			<label class="block">New branch <input class="w-full rounded border p-1" bind:value={newBranch} disabled={busy} maxlength="200" /></label>
			<button type="button" onclick={createBranch} disabled={busy || !branch || !newBranch.trim()} class="rounded border px-2 py-1 disabled:opacity-50">Create branch</button>
			{#if createdBranch}<p>{createdBranch}</p>{/if}
		</details>
		<details>
			<summary class="cursor-pointer">Open a GitHub pull request</summary>
			<p>Uses the selected branch already on GitHub; local changes are not pushed. The Kitchen token needs pull request write permission.</p>
			<label class="block">Target branch <input class="w-full rounded border p-1" bind:value={targetBranch} disabled={busy} /></label>
			<label class="block">Title <input class="w-full rounded border p-1" bind:value={prTitle} disabled={busy} maxlength="256" /></label>
			<label class="block">Description <textarea class="w-full rounded border p-1" bind:value={prBody} disabled={busy} maxlength="65536"></textarea></label>
			<button type="button" onclick={createPullRequest} disabled={busy || !branch || !targetBranch || !prTitle.trim()} class="rounded border px-2 py-1 disabled:opacity-50">Create pull request on GitHub</button>
			{#if pullRequest}<p><a href={pullRequest.url} target="_blank" rel="noopener noreferrer" class="underline">View pull request #{pullRequest.number}</a></p>{/if}
		</details>
		<div class="flex items-center gap-2">
			<button type="button" onclick={() => load(selected, branchPage - 1)} disabled={busy || branchPage === 1} class="rounded border px-2 py-1 disabled:opacity-50">Previous branches</button>
			<span>Page {branchPage}</span>
			<button type="button" onclick={() => load(selected, branchPage + 1)} disabled={busy || !more} class="rounded border px-2 py-1 disabled:opacity-50">Next branches</button>
		</div>
	{:else if repositories}
		<div class="flex items-center gap-2">
			<button type="button" onclick={() => load(undefined, repoPage - 1)} disabled={busy || repoPage === 1} class="rounded border px-2 py-1 disabled:opacity-50">Previous repositories</button>
			<span>Page {repoPage}</span>
			<button type="button" onclick={() => load(undefined, repoPage + 1)} disabled={busy || !more} class="rounded border px-2 py-1 disabled:opacity-50">Next repositories</button>
		</div>
	{/if}
	{#if message}<p class="text-red-600">{message}</p>{/if}
	{#if imported}<p>{imported}</p>{/if}
	<p>Import copies files into a new folder. It does not create a Git checkout or support Git history, syncing, or pushing. Pull requests use branches already on GitHub. Source snapshots exclude environment files and other secret-bearing paths; those files will not survive sandbox replacement.</p>
</div>
