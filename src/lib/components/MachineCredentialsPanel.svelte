<script lang="ts">
	import { onMount } from 'svelte';

	type Credential = {
		id: string;
		name: string;
		scopes: Array<'deployments:read' | 'deployments:write'>;
		createdAt: string;
		expiresAt: string;
		revokedAt: string | null;
		lastUsedAt: string | null;
	};

	let { appId, role }: { appId: string; role: 'head_chef' | 'chef' } = $props();
	let credentials = $state<Credential[] | null>(null);
	let busy = $state(false);
	let error = $state('');
	let notice = $state('');
	let name = $state('This Mac');
	let expiresInDays = $state(30);
	let readScope = $state(true);
	let writeScope = $state(true);
	let newToken = $state('');
	let newCredentialId = $state('');
	let tokenInput = $state<HTMLInputElement | null>(null);
	const endpoint = $derived(`/api/kitchen/${appId}/machine-credentials`);

	onMount(() => {
		if (role === 'head_chef') void load();
	});

	async function responseError(response: Response) {
		const body = (await response.json().catch(() => null)) as { error?: { message?: string } } | null;
		return body?.error?.message ?? `Request failed (${response.status}).`;
	}

	async function load() {
		busy = true;
		error = '';
		try {
			const response = await fetch(endpoint);
			if (!response.ok) throw new Error(await responseError(response));
			const body = (await response.json()) as { credentials: Credential[] };
			credentials = body.credentials;
		} catch (cause) {
			error = cause instanceof Error ? cause.message : String(cause);
		} finally {
			busy = false;
		}
	}

	async function create() {
		busy = true;
		error = '';
		notice = '';
		newToken = '';
		newCredentialId = '';
		try {
			const scopes = [
				...(readScope ? ['deployments:read' as const] : []),
				...(writeScope ? ['deployments:write' as const] : [])
			];
			const response = await fetch(endpoint, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ name, expiresInDays, scopes })
			});
			if (!response.ok) throw new Error(await responseError(response));
			const body = (await response.json()) as { token: string; credential: Credential };
			newToken = body.token;
			newCredentialId = body.credential.id;
			notice = 'Copy this token now. It will not be shown again.';
			name = '';
			await load();
		} catch (cause) {
			error = cause instanceof Error ? cause.message : String(cause);
		} finally {
			busy = false;
		}
	}

	async function copyToken() {
		try {
			await navigator.clipboard.writeText(newToken);
			notice = 'Token copied. Store it in your agent credential vault.';
		} catch {
			tokenInput?.focus();
			tokenInput?.select();
			notice = 'Select and copy the token manually.';
		}
	}

	async function revoke(credential: Credential) {
		if (!confirm(`Revoke ${credential.name}? Agents using it will immediately lose access.`)) return;
		busy = true;
		error = '';
		notice = '';
		try {
			const response = await fetch(endpoint, {
				method: 'DELETE',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ credentialId: credential.id })
			});
			if (!response.ok) throw new Error(await responseError(response));
			if (newCredentialId === credential.id) {
				newToken = '';
				newCredentialId = '';
			}
			await load();
		} catch (cause) {
			error = cause instanceof Error ? cause.message : String(cause);
		} finally {
			busy = false;
		}
	}
</script>

<div class="space-y-2 rounded-md border border-slate-200 bg-white p-2 text-[11px] text-slate-600" data-testid="machine-credentials-panel">
	{#if role !== 'head_chef'}
		<p>Only the Head Chef can manage machine credentials.</p>
	{:else}
		<p>App-scoped tokens for trusted local agents. Write access requires current Head-Chef membership on every request.</p>
		<p class="text-amber-800">Deployed agent code can use App runtime permissions and secrets. Issue tokens only to agents you trust.</p>

		{#if newToken}
			<div class="space-y-1 rounded border border-emerald-200 bg-emerald-50 p-2 text-emerald-900">
				<p class="font-medium">Token shown once</p>
				<input
					bind:this={tokenInput}
					data-testid="machine-token"
					readonly
					value={newToken}
					aria-label="New machine token"
					class="w-full rounded border border-emerald-200 bg-white px-1.5 py-1 font-mono text-[10px]"
					onclick={() => tokenInput?.select()}
				/>
				<button type="button" onclick={copyToken} class="rounded bg-emerald-700 px-2 py-1 text-white">Copy token</button>
			</div>
		{/if}
		{#if notice}<p class="text-emerald-700" role="status">{notice}</p>{/if}
		{#if error}<p class="text-red-600" role="alert">{error}</p>{/if}

		<form class="space-y-1.5 border-t border-slate-100 pt-2" onsubmit={(event) => { event.preventDefault(); void create(); }}>
			<label class="block">Name
				<input data-testid="machine-credential-name" bind:value={name} required maxlength="80" placeholder="This Mac" class="mt-0.5 w-full rounded border border-slate-200 px-1.5 py-1" />
			</label>
			<label class="block">Expires
				<select bind:value={expiresInDays} class="mt-0.5 w-full rounded border border-slate-200 px-1.5 py-1">
					<option value={7}>7 days</option>
					<option value={30}>30 days</option>
					<option value={90}>90 days</option>
				</select>
			</label>
			<label class="flex items-center gap-1.5"><input type="checkbox" bind:checked={readScope} /> Read deployments</label>
			<label class="flex items-center gap-1.5"><input type="checkbox" bind:checked={writeScope} /> Deploy and roll back</label>
			<button data-testid="machine-credential-create" disabled={busy || !name.trim() || (!readScope && !writeScope)} class="w-full rounded bg-slate-800 px-2 py-1 text-white disabled:opacity-50">Create token</button>
		</form>

		{#if credentials}
			<div class="space-y-1.5 border-t border-slate-100 pt-2">
				{#each credentials as credential (credential.id)}
					<div class="rounded border border-slate-100 p-1.5">
						<div class="flex items-start justify-between gap-2">
							<div class="min-w-0">
								<p class="truncate font-medium text-slate-800">{credential.name}</p>
								<p class="text-slate-400">{credential.scopes.map((scope) => scope === 'deployments:read' ? 'read' : 'write').join(', ')}</p>
							</div>
							{#if !credential.revokedAt}
								<button type="button" data-testid={`machine-credential-revoke-${credential.id}`} disabled={busy} onclick={() => revoke(credential)} class="shrink-0 text-red-700 underline">Revoke</button>
							{/if}
						</div>
						<p class="mt-1 text-slate-400">Expires {new Date(credential.expiresAt).toLocaleDateString()}{credential.revokedAt ? ' · revoked' : ''}{credential.lastUsedAt ? ` · last used ${new Date(credential.lastUsedAt).toLocaleString()}` : ' · unused'}</p>
					</div>
				{:else}
					<p class="text-slate-400">No machine credentials yet.</p>
				{/each}
			</div>
		{/if}
	{/if}
</div>
