<script lang="ts">
	import TopBar from '$lib/components/TopBar.svelte';
	import ChatMessage from '$lib/components/ChatMessage.svelte';
	import ToolCall from '$lib/components/ToolCall.svelte';
	import Composer from '$lib/components/Composer.svelte';
	import FilesPanel from '$lib/components/FilesPanel.svelte';
	import GitPanel from '$lib/components/GitPanel.svelte';
	import MachineCredentialsPanel from '$lib/components/MachineCredentialsPanel.svelte';
	import { OpencodeSession, type PromptFile } from '$lib/opencode/session.svelte';
	import { acceptAttribute, supportedCategoryLabel, supportsAnyAttachment, supportsAttachment } from '$lib/attachments';
	import { renderMarkdown } from '$lib/markdown';
	import type { PageData } from './$types';

	let { data }: { data: PageData } = $props();

	const session = new OpencodeSession(data.app.id, data.app.sourceSavedAt);
	let sandboxEnabled = $state(data.app.sandboxEnabled);
	let sandboxSaving = $state(false);
	let sandboxError = $state<string | null>(null);
	let hasDeployment = $derived(session.deployed || Boolean(data.app.cfWorkerId));
	let composerValue = $state('');
	let ready = $state(false);
	let initError = $state<string | null>(null);
	let pendingFiles = $state<PromptFile[]>([]);
	let attachError = $state<string | null>(null);
	let fileInput: HTMLInputElement;
	let attachAccept = $derived(acceptAttribute(session.model?.capabilities));
	let attachEnabled = $derived(supportsAnyAttachment(session.model?.capabilities));
	let attachLabel = $derived(
		attachEnabled ? `📎 Attach ${supportedCategoryLabel(session.model?.capabilities)}` : `📎 Attach`
	);
	let destroying = $state(false);
	let storage = $state<{ linked: { databaseId: string; databaseName: string } | null; orphans: Array<{ databaseId: string; databaseName: string }> } | null>(null);
	let storageBusy = $state(false);
	let storageError = $state<string | null>(null);
	let secrets = $state<{
		kitchen: Array<{ name: string; agentVisible: boolean }>;
		appSecrets: Array<{ name: string; agentVisible: boolean; overridesKitchenSecret?: boolean }>;
	} | null>(null);
	let gitOpen = $state(false);
	let machineOpen = $state(false);
	let secretsBusy = $state(false);
	let secretsError = $state<string | null>(null);
	let secretName = $state('');
	let secretValue = $state('');
	let secretScope = $state<'app' | 'kitchen'>('app');
	let secretAgentVisible = $state(true);
	let skillsOpen = $state(false);
	let appSkillOverrides = $state(new Map(data.appSkillOverrides.map((o) => [o.skillId, o.enabled])));
	let kitchenSkillIds = $state(new Set(data.kitchenSkillIds));
	let skillSaving = $state<string | null>(null);
	let skillError = $state<string | null>(null);
	let requestedSecretValue = $state<Record<string, string>>({});
	let requestedSecretBusy = $state<string | null>(null);
	let requestedSecretError = $state<Record<string, string>>({});
	let accessRules = $state<Array<{ id: string; ruleType: 'email' | 'domain'; value: string }> | null>(null);
	let accessBusy = $state(false);
	let accessError = $state<string | null>(null);
	let accessRuleType = $state<'email' | 'domain'>('email');
	let accessRuleValue = $state('');

	let panelTab = $state<'timeline' | 'preview' | 'menu'>(data.app.sandboxEnabled ? 'timeline' : 'menu');
	let rightPaneTab = $state<'preview' | 'files'>('preview');
	let previewPort = $state('8787');
	let previewSrc = $state<string | null>(null);

	function openFiles() {
		rightPaneTab = 'files';
		panelTab = 'preview';
	}

	$effect(() => {
		if (!sandboxEnabled) {
			session.dispose();
			ready = false;
			initError = null;
			return;
		}

		let active = true;
		initError = null;
		session
			.init()
			.then(() => {
				if (active) ready = true;
			})
			.catch((err) => {
				if (active) initError = err instanceof Error ? err.message : String(err);
			});
		return () => {
			active = false;
			session.dispose();
		};
	});

	function submit(text: string) {
		composerValue = '';
		const files = pendingFiles;
		pendingFiles = [];
		session.sendPrompt(text, files).catch((err) => {
			attachError = err instanceof Error ? err.message : String(err);
		});
	}

	function toolIcon(tool: string) {
		if (tool.includes('read') || tool.includes('list') || tool.includes('grep')) return '🔎';
		if (tool.includes('write') || tool.includes('edit')) return '📝';
		if (tool.includes('bash') || tool.includes('shell')) return '💻';
		return '⚙️';
	}

	async function loadStorage() {
		if (data.app.role !== 'head_chef') return;
		storageBusy = true;
		storageError = null;
		try {
			const response = await fetch(`/api/kitchen/${data.app.id}/storage`);
			if (!response.ok) throw new Error(await response.text());
			storage = await response.json();
		} catch (err) {
			storageError = err instanceof Error ? err.message : String(err);
		} finally {
			storageBusy = false;
		}
	}

	async function storageAction(action: 'unlink' | 'destroy' | 'relink', databaseId?: string) {
		const linked = storage?.linked;
		const confirmation = action === 'destroy' && linked
			? prompt(`This permanently deletes all data. Type DELETE ${linked.databaseName} to continue:`)
			: action === 'unlink' && linked
				? prompt(`This keeps the database and makes it available to relink. Type ${linked.databaseName} to continue:`)
				: '';
		if (confirmation === null) return;
		storageBusy = true;
		storageError = null;
		try {
			const response = await fetch(`/api/kitchen/${data.app.id}/storage`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ action, databaseId, confirmation })
			});
			if (!response.ok) throw new Error(await response.text());
			await loadStorage();
		} catch (err) {
			storageError = err instanceof Error ? err.message : String(err);
			storageBusy = false;
		}
	}

	// Attachments go to opencode as a multimodal content part sent straight to
	// the model — they only work with a model whose capabilities cover the
	// attached media type. See docs/01_hardcoded_demo.md's attachment findings.
	// The file picker's `accept` is already restricted to what the current
	// model supports (see attachAccept above), but that's just a UI hint the
	// OS is free to ignore — re-check the real mime type here too.
	function onFilePicked(e: Event) {
		attachError = null;
		const file = (e.target as HTMLInputElement).files?.[0];
		if (!file) return;
		const mime = file.type || 'application/octet-stream';
		if (!supportsAttachment(mime, session.model?.capabilities)) {
			attachError = `"${session.model?.name ?? 'this model'}" doesn't support attaching ${mime} files`;
			(e.target as HTMLInputElement).value = '';
			return;
		}
		const reader = new FileReader();
		reader.onload = () => {
			pendingFiles = [...pendingFiles, { uri: reader.result as string, mime, name: file.name }];
		};
		reader.readAsDataURL(file);
		(e.target as HTMLInputElement).value = '';
	}

	function removePendingFile(name: string) {
		pendingFiles = pendingFiles.filter((f) => f.name !== name);
	}

	function openPreview() {
		const port = Number(previewPort);
		if (!Number.isInteger(port) || port <= 0) return;
		previewSrc = `/api/kitchen/${data.app.id}/preview/${port}/`;
		rightPaneTab = 'preview';
		panelTab = 'preview';
	}

	function startDevServer() {
		const port = Number(previewPort) || 8787;
		session.sendPrompt(
			`Start this project's dev server on port ${port} (\`npx wrangler dev --port ${port} --ip 0.0.0.0\`, or the equivalent for whatever this project's stack is if you've changed it away from Workers) and keep it running in the background so the Preview panel can reach it. Reply once it's up so I know to open the preview.`
		);
		panelTab = 'timeline';
	}

	async function destroy() {
		if (destroying || sandboxSaving) return;
		if (!confirm('Destroy this sandbox? This stops (or deletes) it entirely.')) return;
		destroying = true;
		sandboxError = null;
		try {
			await session.destroySandbox();
		} catch (err) {
			sandboxError = err instanceof Error ? err.message : String(err);
		} finally {
			destroying = false;
		}
	}

	let appName = $state(data.app.name);

	async function renameApp(name: string) {
		const previous = appName;
		appName = name;
		const form = new FormData();
		form.set('name', name);
		const response = await fetch('?/rename', {
			method: 'POST',
			body: form,
			headers: { 'x-sveltekit-action': 'true' }
		});
		if (!response.ok) appName = previous;
	}

	function sandboxActionError(body: { data?: unknown } | null) {
		const fallback = 'Could not save the coding workspace setting.';
		if (typeof body?.data === 'string') {
			try {
				const parsed = JSON.parse(body.data) as unknown;
				if (Array.isArray(parsed) && typeof parsed[1] === 'string') return parsed[1];
			} catch {}
		}
		if (body?.data && typeof body.data === 'object' && 'message' in body.data) {
			return typeof body.data.message === 'string' ? body.data.message : fallback;
		}
		return fallback;
	}

	async function saveSandboxEnabled(enabled: boolean) {
		if (destroying) return;
		sandboxSaving = true;
		sandboxError = null;
		try {
			const form = new FormData();
			form.set('enabled', String(enabled));
			const response = await fetch('?/setSandboxEnabled', {
				method: 'POST',
				body: form,
				headers: { 'x-sveltekit-action': 'true' }
			});
			const body = (await response.json().catch(() => null)) as {
				type?: string;
				data?: unknown;
			} | null;
			if (!response.ok || body?.type === 'failure') {
				throw new Error(sandboxActionError(body));
			}
			sandboxEnabled = enabled;
			panelTab = enabled ? 'timeline' : 'menu';
		} catch (err) {
			sandboxError = err instanceof Error ? err.message : String(err);
		} finally {
			sandboxSaving = false;
		}
	}

	async function loadSecrets() {
		secretsBusy = true;
		secretsError = null;
		try {
			const response = await fetch(`/api/kitchen/${data.app.id}/secrets`);
			if (!response.ok) throw new Error(await response.text());
			secrets = await response.json();
		} catch (err) {
			secretsError = err instanceof Error ? err.message : String(err);
		} finally { secretsBusy = false; }
	}

	async function saveSecret() {
		secretsBusy = true;
		secretsError = null;
		try {
			const response = await fetch(`/api/kitchen/${data.app.id}/secrets`, {
				method: 'POST', headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					scope: secretScope,
					name: secretName.trim(),
					value: secretValue,
					// Kitchen secrets can be hidden from the coding agent while
					// remaining available to platform-mediated deployment.
					agentVisible: secretScope === 'kitchen' ? secretAgentVisible : true
				})
			});
			if (!response.ok) throw new Error(await response.text());
			secretName = ''; secretValue = ''; secretAgentVisible = true;
			await loadSecrets();
		} catch (err) { secretsError = err instanceof Error ? err.message : String(err); secretsBusy = false; }
	}

	async function removeSecret(scope: 'app' | 'kitchen', name: string) {
		if (!confirm(`Delete ${name}? New runs will no longer receive it.`)) return;
		secretsBusy = true;
		try {
			const response = await fetch(`/api/kitchen/${data.app.id}/secrets`, { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ scope, name }) });
			if (!response.ok) throw new Error(await response.text());
			await loadSecrets();
		} catch (err) { secretsError = err instanceof Error ? err.message : String(err); secretsBusy = false; }
	}

	function appSkillState(skillId: string): 'inherit' | 'on' | 'off' {
		const override = appSkillOverrides.get(skillId);
		if (override === true) return 'on';
		if (override === false) return 'off';
		return 'inherit';
	}

	async function saveAppSkill(skillId: string, value: 'inherit' | 'on' | 'off') {
		skillSaving = skillId;
		skillError = null;
		const previous = appSkillOverrides.get(skillId);
		const next = new Map(appSkillOverrides);
		if (value === 'inherit') next.delete(skillId);
		else next.set(skillId, value === 'on');
		appSkillOverrides = next;
		try {
			const form = new FormData();
			form.set('skillId', skillId);
			form.set('value', value);
			const response = await fetch('?/saveAppSkill', {
				method: 'POST',
				body: form,
				headers: { 'x-sveltekit-action': 'true' }
			});
			if (!response.ok) {
				let message = 'Could not save skill.';
				try { const body = await response.json() as { data?: { message?: string } }; message = body?.data?.message ?? message; } catch {}
				throw new Error(message);
			}
		} catch (err) {
			const rollback = new Map(appSkillOverrides);
			if (previous === undefined) rollback.delete(skillId); else rollback.set(skillId, previous);
			appSkillOverrides = rollback;
			skillError = err instanceof Error ? err.message : String(err);
		} finally { skillSaving = null; }
	}

	function secretRequest(item: { input: Record<string, unknown> }) {
		const name = typeof item.input.name === 'string' ? item.input.name : '';
		const reason = typeof item.input.reason === 'string' ? item.input.reason : '';
		return { name, reason, valid: /^[A-Z][A-Z0-9_]{0,127}$/.test(name) };
	}

	async function fulfilSecretRequest(itemId: string, name: string) {
		const value = requestedSecretValue[itemId] ?? '';
		if (!value) return;
		requestedSecretBusy = itemId;
		requestedSecretError = { ...requestedSecretError, [itemId]: '' };
		try {
			const response = await fetch(`/api/kitchen/${data.app.id}/secrets`, {
				method: 'POST', headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ scope: 'app', name, value })
			});
			if (!response.ok) throw new Error(await response.text());
			requestedSecretValue = { ...requestedSecretValue, [itemId]: '' };
			await session.sendPrompt(`The user securely added ${name}. It will be available to new runs and deploys by that environment-variable name; never ask for or print its value.`);
		} catch (err) {
			requestedSecretError = { ...requestedSecretError, [itemId]: err instanceof Error ? err.message : String(err) };
		} finally { requestedSecretBusy = null; }
	}

	async function loadAccessRules() {
		accessBusy = true;
		accessError = null;
		try {
			const response = await fetch(`/api/kitchen/${data.app.id}/access-rules`);
			if (!response.ok) throw new Error(await response.text());
			accessRules = await response.json();
		} catch (err) {
			accessError = err instanceof Error ? err.message : String(err);
		} finally { accessBusy = false; }
	}

	async function addAccessRule() {
		accessBusy = true;
		accessError = null;
		try {
			const response = await fetch(`/api/kitchen/${data.app.id}/access-rules`, {
				method: 'POST', headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ ruleType: accessRuleType, value: accessRuleValue.trim() })
			});
			if (!response.ok) throw new Error(await response.text());
			accessRuleValue = '';
			await loadAccessRules();
		} catch (err) { accessError = err instanceof Error ? err.message : String(err); accessBusy = false; }
	}

	async function removeAccessRule(ruleId: string) {
		accessBusy = true;
		accessError = null;
		try {
			const response = await fetch(`/api/kitchen/${data.app.id}/access-rules`, {
				method: 'DELETE', headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ ruleId })
			});
			if (!response.ok) throw new Error(await response.text());
			await loadAccessRules();
		} catch (err) { accessError = err instanceof Error ? err.message : String(err); accessBusy = false; }
	}
</script>

<div class="flex h-screen flex-col overflow-hidden">
	<TopBar
		kitchenName={data.app.kitchenName}
		kitchenHref={`/kitchens/${data.app.kitchenId}`}
		appName={appName}
		onRenameApp={renameApp}
		name={data.user.name || data.user.email}
		userHref={`/users/${data.user.id}`}
		role={data.app.role === 'head_chef' ? 'Head Chef' : 'Chef'}
	/>

	<div class="flex items-center gap-1 border-b border-slate-200 bg-white px-3 pt-2 md:hidden">
		{#if sandboxEnabled}
		<button
			type="button"
			onclick={() => (panelTab = 'timeline')}
			class="rounded-t-md border-b-2 px-3 py-1.5 text-xs font-medium {panelTab === 'timeline'
				? 'border-blue-600 text-blue-700'
				: 'border-transparent text-slate-500'}">Chat</button
		>
		<button
			type="button"
			onclick={() => {
				rightPaneTab = 'preview';
				panelTab = 'preview';
			}}
			class="rounded-t-md border-b-2 px-3 py-1.5 text-xs font-medium {panelTab === 'preview' &&
			rightPaneTab === 'preview'
				? 'border-blue-600 text-blue-700'
				: 'border-transparent text-slate-500'}">Preview</button
		>
		<button
			type="button"
			data-testid="mobile-files-tab"
			onclick={openFiles}
			class="rounded-t-md border-b-2 px-3 py-1.5 text-xs font-medium {panelTab === 'preview' &&
			rightPaneTab === 'files'
				? 'border-blue-600 text-blue-700'
				: 'border-transparent text-slate-500'}">Files</button
		>
		<button
			type="button"
			data-testid="mobile-app-menu-tab"
			onclick={() => (panelTab = 'menu')}
			class="rounded-t-md border-b-2 px-3 py-1.5 text-xs font-medium {panelTab === 'menu'
				? 'border-blue-600 text-blue-700'
				: 'border-transparent text-slate-500'}">App</button
		>
		{:else}
			<button
				type="button"
				data-testid="mobile-app-menu-tab"
				onclick={() => (panelTab = 'menu')}
				class="rounded-t-md border-b-2 border-blue-600 px-3 py-1.5 text-xs font-medium text-blue-700"
			>App settings</button>
		{/if}
	</div>

	<div class="flex flex-1 overflow-hidden">
		<aside
			class="w-full shrink-0 flex-col overflow-y-auto border-r border-slate-200 bg-slate-50/60 p-3 md:w-56 {panelTab ===
			'menu'
				? 'flex'
				: 'hidden md:flex'}"
		>
			<p class="mb-2 px-2 text-[11px] font-semibold tracking-wide text-slate-400 uppercase">
				App
			</p>
			<div class="flex items-center gap-2 rounded-lg bg-white px-2.5 py-2 text-sm shadow-sm">
				<span
					class="h-1.5 w-1.5 shrink-0 rounded-full {!sandboxEnabled
						? 'bg-slate-300'
						: session.busy
							? 'bg-blue-500'
							: 'bg-emerald-500'}"
				></span>
				<span class="truncate text-slate-700">{appName}</span>
			</div>

			<section class="mt-3 rounded-lg border border-slate-200 bg-white p-2.5" data-testid="coding-workspace-settings">
				<div class="flex items-center justify-between gap-2">
					<h2 class="text-xs font-semibold text-slate-800">Coding workspace</h2>
					<span class="text-[11px] {sandboxEnabled ? 'text-emerald-700' : 'text-slate-400'}">
						{sandboxEnabled ? 'On' : 'Off'}
					</span>
				</div>
				{#if data.app.role === 'head_chef'}
					<label class="mt-2 flex items-start gap-2 text-[11px] text-slate-600">
						<input
							type="checkbox"
							data-testid="sandbox-enabled"
							checked={sandboxEnabled}
							disabled={sandboxSaving || destroying}
							onchange={(event) => saveSandboxEnabled(event.currentTarget.checked)}
							class="mt-0.5"
						/>
						<span>Enable sandbox and coding agent</span>
					</label>
				{:else}
					<p class="mt-2 text-[11px] text-slate-500">Only the Head Chef can change this setting.</p>
				{/if}
				<p class="mt-2 text-[11px] leading-relaxed text-slate-500">
					Off blocks new sandbox and coding-agent requests, but does not stop an in-flight turn or destroy an existing sandbox. The deployed Worker is unchanged; use Destroy sandbox separately for teardown.
				</p>
				{#if sandboxSaving}<p class="mt-1 text-[11px] text-slate-400">Saving…</p>{/if}
				{#if sandboxError}<p class="mt-1 text-[11px] text-red-600" role="alert">{sandboxError}</p>{/if}
			</section>

			{#if sandboxEnabled}
			<p class="mt-4 mb-2 px-2 text-[11px] font-semibold tracking-wide text-slate-400 uppercase">
				Model
			</p>
			{#if session.models.length > 0}
				<select
					class="rounded-md border border-slate-200 bg-white px-2 py-1.5 text-xs text-slate-700"
					value={session.model?.id}
					onchange={(e) => {
						const m = session.models.find((m) => m.id === (e.target as HTMLSelectElement).value);
						if (m) session.setModel(m);
					}}
				>
					{#each session.models as m (m.id)}
						<option value={m.id}>{m.name}{m.free ? ' (free)' : ''}</option>
					{/each}
				</select>

				{#if session.canSetKitchenDefault}
					{@const isKitchenDefault =
						session.model &&
						session.kitchenDefaultOverride?.id === session.model.id &&
						session.kitchenDefaultOverride?.providerID === session.model.providerID}
					<button
						type="button"
						class="mt-1 self-start px-2 text-left text-[11px] text-blue-600 hover:underline"
						onclick={() => session.setKitchenDefault(isKitchenDefault ? null : session.model)}
					>
						{isKitchenDefault
							? 'Clear kitchen default (revert to Luna)'
							: 'Set as this Kitchen’s default'}
					</button>
				{/if}
			{:else if initError}
				<p class="px-2 text-xs text-red-600">Unavailable — sandbox failed to start.</p>
			{:else}
				<p class="text-shimmer px-2 text-xs text-slate-400">Waking up sandbox…</p>
			{/if}
			{/if}

			<div class="mt-2 space-y-2 pt-2">
				<button
					type="button"
					data-testid="git-panel-toggle"
					onclick={() => (gitOpen = !gitOpen)}
					class="w-full rounded-md border border-slate-200 bg-white px-3 py-2 text-left text-xs font-medium text-slate-700 hover:bg-slate-100"
				>
					🌿 Git repository
					<span class="mt-0.5 block font-normal text-slate-500">
						{sandboxEnabled ? 'Clone, pull, and push with GitHub' : 'Repository and revision metadata'}
					</span>
				</button>
				{#if gitOpen}<GitPanel appId={data.app.id} role={data.app.role} {sandboxEnabled} />{/if}
				<button
					type="button"
					data-testid="machine-panel-toggle"
					onclick={() => (machineOpen = !machineOpen)}
					class="w-full rounded-md border border-slate-200 bg-white px-3 py-2 text-left text-xs font-medium text-slate-700 hover:bg-slate-100"
				>
					🤖 Machine agent
					<span class="mt-0.5 block font-normal text-slate-500">Deploy and roll back from this Mac</span>
				</button>
				{#if machineOpen}<MachineCredentialsPanel appId={data.app.id} role={data.app.role} />{/if}
				<button
					type="button"
					onclick={loadSecrets}
					disabled={secretsBusy}
					class="w-full rounded-md border border-slate-200 bg-white px-3 py-2 text-left text-xs font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-50"
				>
					🔐 App secrets
					<span class="mt-0.5 block font-normal text-slate-500">Add or rotate this App’s credentials</span>
				</button>
				{#if secrets}
					<div class="space-y-2 rounded-md border border-slate-200 bg-white p-2 text-[11px] text-slate-600">
						<p>Values are write-only and never shown again.</p>
						<div class="space-y-1">
							<p class="font-medium">App secrets</p>
							{#each secrets.appSecrets as secret (secret.name)}
								<div class="flex justify-between gap-1"><span class="truncate">{secret.name}{secret.overridesKitchenSecret ? ' (overrides Kitchen)' : ''}</span><button type="button" onclick={() => removeSecret('app', secret.name)} class="text-red-700 underline">Delete</button></div>
							{/each}
							{#if !secrets.appSecrets.length}<p>None yet.</p>{/if}
						</div>
						<div class="space-y-1">
							<p class="font-medium">Kitchen secrets inherited by this App</p>
							{#each secrets.kitchen as secret (secret.name)}
								<div class="flex justify-between gap-1">
									<span class="truncate">{secret.name}{secret.agentVisible ? '' : ' (deploy-only — agent never sees this)'}</span>
									{#if data.app.role === 'head_chef'}<button type="button" onclick={() => removeSecret('kitchen', secret.name)} class="text-red-700 underline">Delete</button>{/if}
								</div>
							{/each}
							{#if !secrets.kitchen.length}<p>None yet.</p>{/if}
						</div>
						<form class="space-y-1" onsubmit={(event) => { event.preventDefault(); saveSecret(); }}>
							{#if data.app.role === 'head_chef'}<select bind:value={secretScope} class="w-full rounded border border-slate-200 px-1 py-1"><option value="app">This App</option><option value="kitchen">Kitchen (shared)</option></select>{/if}
							<input bind:value={secretName} placeholder="GOOGLE_MAPS_API_KEY" class="w-full rounded border border-slate-200 px-1 py-1" />
							<input bind:value={secretValue} type="password" autocomplete="off" placeholder="Paste value (write-only)" class="w-full rounded border border-slate-200 px-1 py-1" />
							{#if secretScope === 'kitchen'}
								<label class="flex items-center gap-1.5 px-0.5 text-[11px] text-slate-600">
									<input type="checkbox" bind:checked={secretAgentVisible} />
									Give the coding agent this secret (uncheck for platform-only credentials like a Cloudflare deploy token)
								</label>
							{/if}
							<button disabled={secretsBusy} class="w-full rounded bg-slate-800 px-2 py-1 text-white">Save {secretScope === 'kitchen' ? 'Kitchen' : 'App'} secret</button>
						</form>
					</div>
				{/if}
				{#if secretsError}<p class="text-[11px] text-red-600">{secretsError}</p>{/if}
				{#if data.app.role === 'head_chef'}
					<form method="POST" action="?/setSubdomain" class="space-y-1 rounded-md border border-slate-200 bg-white p-2 text-[11px]">
						<label class="block font-medium text-slate-700">App subdomain
							<div class="flex items-center gap-1"><input name="subdomain" required maxlength="63" value={data.app.subdomain ?? ''} placeholder="romanian-reader" class="min-w-0 flex-1 rounded border border-slate-200 px-2 py-1" /><span class="text-slate-500">.vibe.kitchen</span></div>
						</label>
						<p class="text-slate-500">Save, then deploy this App to claim the hostname.</p>
						<button class="rounded bg-slate-800 px-2 py-1 text-white">Save subdomain</button>
					</form>
					<button
						type="button"
						onclick={loadStorage}
						disabled={storageBusy}
						class="w-full rounded-md border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-50"
					>
						🗄️ {storage ? 'Refresh storage' : 'Manage storage'}
					</button>
					{#if storage}
						<div class="space-y-1 rounded-md border border-slate-200 bg-white p-2 text-[11px] text-slate-600">
							{#if storage.linked}
								<p class="break-all font-medium">Linked: {storage.linked.databaseName}</p>
								<button type="button" onclick={() => storageAction('unlink')} disabled={storageBusy} class="mr-2 text-amber-700 underline">Unlink (keep data)</button>
								<button type="button" onclick={() => storageAction('destroy')} disabled={storageBusy} class="text-red-700 underline">Permanently delete</button>
							{:else}
								<p>No database linked. Deploy creates a new one.</p>
							{/if}
							{#if storage.orphans.length}
								<p class="mt-2 font-medium">Unlinked Vibe databases</p>
								{#each storage.orphans as orphan (orphan.databaseId)}
									<div class="flex items-center justify-between gap-1"><span class="truncate">{orphan.databaseName}</span><button type="button" onclick={() => storageAction('relink', orphan.databaseId)} disabled={storageBusy || !!storage.linked} class="text-blue-700 underline">Relink</button></div>
								{/each}
							{/if}
						</div>
					{/if}
					{#if storageError}<p class="text-[11px] text-red-600">{storageError}</p>{/if}
				{/if}

				{#if sandboxEnabled}
				<button
					type="button"
					data-testid="app-skills-toggle"
					onclick={() => (skillsOpen = !skillsOpen)}
					class="w-full rounded-md border border-slate-200 bg-white px-3 py-2 text-left text-xs font-medium text-slate-700 hover:bg-slate-100"
				>
					🧩 App skills
					<span class="mt-0.5 block font-normal text-slate-500">Add or override this Kitchen’s skills for this app</span>
				</button>
				{#if skillsOpen}
					<div class="space-y-2 rounded-md border border-slate-200 bg-white p-2 text-[11px] text-slate-600" data-testid="app-skills-panel">
						<p>Kitchen defaults apply unless you override them here. Changes take effect the next time the agent works in this app.</p>
						{#each data.skillCatalog as skill (skill.id)}
							{@const state = appSkillState(skill.id)}
							{@const kitchenOn = kitchenSkillIds.has(skill.id)}
							<div class="rounded border border-slate-100 p-2">
								<div class="flex items-start justify-between gap-2">
									<div>
										<p class="font-medium text-slate-800">{skill.name}</p>
										<p class="text-slate-500">{skill.summary}</p>
										<p class="mt-0.5 text-slate-400">Kitchen default: {kitchenOn ? 'on' : 'off'}{state !== 'inherit' ? ` · app override: ${state}` : ''}</p>
									</div>
									<label class="shrink-0">
										<span class="sr-only">{skill.name} for this app</span>
										<select
											data-testid={`app-skill-${skill.id}`}
											class="rounded border border-slate-200 px-1 py-1 text-[11px]"
											value={state}
											disabled={skillSaving === skill.id}
											onchange={(e) => saveAppSkill(skill.id, (e.target as HTMLSelectElement).value as 'inherit' | 'on' | 'off')}
										>
											<option value="inherit">Inherit Kitchen ({kitchenOn ? 'on' : 'off'})</option>
											<option value="on">On for this app</option>
											<option value="off">Off for this app</option>
										</select>
									</label>
								</div>
							</div>
						{/each}
						{#if skillError}<p class="text-red-600">{skillError}</p>{/if}
					</div>
				{/if}
				{/if}

				{#if sandboxEnabled}
				<button
					type="button"
					data-testid="save-source"
					onclick={() => session.saveSource()}
					disabled={session.savingSource || session.destroyed}
					class="w-full rounded-md border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-50"
				>
					{session.savingSource ? 'Saving…' : '💾 Save source now'}
				</button>
				<p class="px-0.5 text-[11px] text-slate-400">
					{#if session.sourceSaveError}
						<span class="text-red-600">{session.sourceSaveError}</span>
					{:else if session.sourceSavedAt}
						Source saved {new Date(session.sourceSavedAt).toLocaleString()}
					{:else}
						Source not saved yet — also saved automatically on deploy and before the sandbox is destroyed.
					{/if}
				</p>

				<button
					type="button"
					data-testid="deploy-project"
					onclick={() => session.deploy()}
					disabled={session.deploying || session.destroyed}
					class="w-full rounded-md border border-blue-200 bg-blue-50 px-3 py-1.5 text-xs font-medium text-blue-700 hover:bg-blue-100 disabled:opacity-50"
				>
					{session.deploying && session.deployResult?.action !== 'undeploy'
						? 'Deploying…'
						: '🚀 Deploy to Cloudflare'}
				</button>

				{#if session.deployed}
					<button
						type="button"
						data-testid="undeploy-project"
						onclick={() => session.undeploy()}
						disabled={session.deploying || session.destroyed}
						class="w-full rounded-md border border-amber-200 bg-amber-50 px-3 py-1.5 text-xs font-medium text-amber-800 hover:bg-amber-100 disabled:opacity-50"
					>
						{session.deploying && session.deployResult?.action === 'undeploy'
							? 'Tearing down…'
							: '⏏️ Tear down deployed worker'}
					</button>
				{/if}

				{#if session.deployResult}
					<div
						data-testid="deploy-result"
						class="rounded-md border px-2.5 py-2 text-xs {session.deployResult.success
							? 'border-emerald-200 bg-emerald-50 text-emerald-800'
							: 'border-red-200 bg-red-50 text-red-700'}"
					>
						{#if session.deployResult.action === 'undeploy'}
							{#if session.deployResult.success}
								<p>Worker torn down.</p>
							{:else}
								<p class="mb-1 font-medium">Teardown failed</p>
								<pre class="max-h-32 overflow-y-auto whitespace-pre-wrap">{session.deployResult.log}</pre>
							{/if}
						{:else if session.deployResult.success && session.deployResult.url}
							<p>
								Live at
								<a
									href={session.deployResult.url}
									target="_blank"
									rel="noreferrer"
									class="font-medium underline"
								>
									{session.deployResult.url}
								</a>
							</p>
							{#if session.deployResult.revision}
								<p class="mt-1">Revision <code>{session.deployResult.revision.slice(0, 12)}</code></p>
							{/if}
						{:else if session.deployResult.success}
							<p>Deployed without an App URL.</p>
						{:else}
							<p class="mb-1 font-medium">Deploy failed</p>
							<pre class="max-h-32 overflow-y-auto whitespace-pre-wrap">{session.deployResult.log}</pre>
						{/if}
					</div>
				{/if}
				{/if}

				<button
					type="button"
					onclick={loadAccessRules}
					disabled={accessBusy}
					class="w-full rounded-md border border-slate-200 bg-white px-3 py-2 text-left text-xs font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-50"
				>
					🔒 App access
					<span class="mt-0.5 block font-normal text-slate-500">Automatic Access policies for Kitchen members, organisation owners, and Executive Chefs</span>
				</button>
				{#if accessRules}
					<div class="space-y-2 rounded-md border border-slate-200 bg-white p-2 text-[11px] text-slate-600">
						{#if !hasDeployment}
							<p>Deploy this app at least once before configuring access rules.</p>
						{:else}
							<p>
								{accessRules.length
									? 'These additional people can use the app. Kitchen members, organisation owners, and Executive Chefs always have access.'
									: 'Kitchen members, organisation owners, and Executive Chefs can use this app after Vibe Kitchen sign-in. Add rules below to allow other people.'}
							</p>
							<div class="space-y-1">
								{#each accessRules as rule (rule.id)}
									<div class="flex justify-between gap-1">
										<span class="truncate">{rule.ruleType === 'domain' ? `@${rule.value}` : rule.value}</span>
										<button type="button" onclick={() => removeAccessRule(rule.id)} class="text-red-700 underline">Revoke</button>
									</div>
								{/each}
								{#if !accessRules.length}<p>No additional rules.</p>{/if}
							</div>
							<form class="space-y-1" onsubmit={(event) => { event.preventDefault(); addAccessRule(); }}>
								<select bind:value={accessRuleType} class="w-full rounded border border-slate-200 px-1 py-1">
									<option value="email">Email address</option>
									<option value="domain">Email domain</option>
								</select>
								<input
									bind:value={accessRuleValue}
									placeholder={accessRuleType === 'email' ? 'person@example.com' : 'example.com'}
									class="w-full rounded border border-slate-200 px-1 py-1"
								/>
								<button disabled={accessBusy || !accessRuleValue.trim()} class="w-full rounded bg-slate-800 px-2 py-1 text-white">Add rule</button>
							</form>
							<p class="text-slate-400">Changes apply immediately — no redeploy needed. <code>/health</code> stays public for deployment checks; keep it non-sensitive.</p>
						{/if}
					</div>
				{/if}
				{#if accessError}<p class="text-[11px] text-red-600">{accessError}</p>{/if}

				<button
					type="button"
					data-testid="destroy-sandbox"
					onclick={destroy}
					disabled={destroying || sandboxSaving || session.destroyed}
					class="w-full rounded-md border border-red-200 bg-red-50 px-3 py-1.5 text-xs font-medium text-red-700 hover:bg-red-100 disabled:opacity-50"
				>
					{session.destroyed ? 'Sandbox destroyed' : destroying ? 'Destroying…' : '🗑️ Destroy sandbox'}
				</button>
			</div>
		</aside>

		{#if sandboxEnabled}
		<section
			class="min-w-0 flex-1 flex-col md:w-1/2 {panelTab === 'timeline' ? 'flex' : 'hidden md:flex'}"
		>
			<div
				class="flex-1 space-y-5 overflow-y-auto p-6"
				data-testid="live-timeline"
			>
				{#if initError}
					<ChatMessage role="agent">
						<p class="text-red-600">
							Couldn't reach the opencode sandbox: {initError}. Is <code>opencode serve</code>
							available on this machine?
						</p>
					</ChatMessage>
				{:else if !ready}
					<p class="text-shimmer text-sm text-slate-400">Starting sandbox…</p>
				{:else if session.items.length === 0}
					<p class="text-sm text-slate-400">Ask for something to get started.</p>
				{/if}

				{#each session.items as item (item.id)}
					{#if item.kind === 'user'}
						<ChatMessage role="user">{item.text}</ChatMessage>
					{:else if item.kind === 'agent-text'}
						<ChatMessage role="agent">
							{#if item.done}
								{@html renderMarkdown(item.text)}
							{:else}
								<span class="text-shimmer">Thinking…</span>
							{/if}
						</ChatMessage>
					{:else if item.kind === 'tool'}
						{#if item.tool === 'request_secret' && secretRequest(item).valid}
							{@const request = secretRequest(item)}
							<div class="rounded-lg border border-blue-200 bg-blue-50 p-3 text-sm" data-testid="secret-request">
								<p class="font-medium text-blue-950">The agent needs {request.name}</p>
								{#if request.reason}<p class="mt-1 text-xs text-blue-800">{request.reason}</p>{/if}
								<form class="mt-3 space-y-2" onsubmit={(event) => { event.preventDefault(); fulfilSecretRequest(item.id, request.name); }}>
									<input bind:value={requestedSecretValue[item.id]} type="password" autocomplete="off" placeholder="Paste value securely" class="w-full rounded border border-blue-200 bg-white px-2 py-1.5 text-xs" />
									<button disabled={requestedSecretBusy === item.id} class="rounded bg-blue-700 px-2.5 py-1.5 text-xs font-medium text-white disabled:opacity-50">{requestedSecretBusy === item.id ? 'Saving…' : `Add ${request.name}`}</button>
								</form>
								<p class="mt-2 text-[11px] text-blue-700">Write-only: the value is never shown to the agent or returned here.</p>
								{#if requestedSecretError[item.id]}<p class="mt-1 text-xs text-red-600">{requestedSecretError[item.id]}</p>{/if}
							</div>
						{:else}
							<ToolCall
							icon={toolIcon(item.tool)}
							status={item.status}
							activeLabel={`Running ${item.tool}`}
							doneLabel={item.status === 'error' ? `${item.tool} failed` : `Ran ${item.tool}`}
						>
							{#snippet children()}
								<pre class="whitespace-pre-wrap">{JSON.stringify(item.input, null, 2)}</pre>
								{#if item.error}
									<p class="mt-1 text-red-500">{item.error}</p>
								{/if}
							{/snippet}
						</ToolCall>
						{/if}
					{:else if item.kind === 'error'}
						<ChatMessage role="agent">
							<p class="text-red-600">⚠️ {item.message}</p>
						</ChatMessage>
					{/if}
				{/each}

				{#each session.pendingPermissions as perm (perm.id)}
					<div
						class="rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm"
						data-testid="permission-request"
					>
						<p class="mb-1 font-medium text-amber-900">Agent wants to: {perm.action}</p>
						{#if perm.resources.length}
							<p class="mb-2 truncate text-xs text-amber-700">{perm.resources.join(', ')}</p>
						{/if}
						<div class="flex gap-2">
							<button
								type="button"
								data-testid="permission-allow-once"
								onclick={() => session.replyPermission(perm.id, 'once')}
								class="rounded-md bg-amber-600 px-3 py-1 text-xs font-medium text-white hover:bg-amber-700"
								>Allow once</button
							>
							<button
								type="button"
								onclick={() => session.replyPermission(perm.id, 'always')}
								class="rounded-md border border-amber-300 bg-white px-3 py-1 text-xs font-medium text-amber-800 hover:bg-amber-100"
								>Always allow</button
							>
							<button
								type="button"
								data-testid="permission-deny"
								onclick={() => session.replyPermission(perm.id, 'reject')}
								class="rounded-md border border-slate-300 bg-white px-3 py-1 text-xs font-medium text-slate-600 hover:bg-slate-100"
								>Deny</button
							>
						</div>
					</div>
				{/each}
			</div>

			<div class="border-t border-slate-200 bg-white p-4">
				{#if pendingFiles.length > 0}
					<div class="mb-2 flex flex-wrap gap-2">
						{#each pendingFiles as f (f.name)}
							<span
								class="flex items-center gap-1.5 rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1 text-xs text-slate-600"
							>
								📎 {f.name}
								<button type="button" onclick={() => removePendingFile(f.name)} class="text-slate-400 hover:text-slate-700"
									>✕</button
								>
							</span>
						{/each}
					</div>
				{/if}

				{#if attachError}
					<div class="mb-2 rounded-md border border-red-200 bg-red-50 px-2.5 py-1.5 text-xs text-red-700">
						{attachError}
					</div>
				{/if}

				<input
					bind:this={fileInput}
					type="file"
					accept={attachAccept}
					class="hidden"
					disabled={!attachEnabled}
					data-testid="attach-file-input"
					onchange={onFilePicked}
				/>
				<button
					type="button"
					data-testid="attach-file"
					disabled={!attachEnabled}
					title={attachEnabled ? undefined : `"${session.model?.name ?? 'This model'}" doesn't support attachments`}
					onclick={() => fileInput.click()}
					class="mb-2 flex w-fit items-center gap-2 rounded-md border border-dashed border-blue-300 bg-blue-50 px-3 py-1.5 text-xs text-blue-700 hover:bg-blue-100 disabled:cursor-not-allowed disabled:border-slate-200 disabled:bg-slate-50 disabled:text-slate-400"
				>
					{attachLabel}
				</button>

				<Composer
					bind:value={composerValue}
					showAttach={false}
					disabled={!ready}
					busy={session.busy}
					placeholder="Ask opencode to do something"
					onSubmit={submit}
					onStop={() => session.interrupt()}
				/>
			</div>
		</section>

		<section
			class="hidden w-full flex-col border-l border-slate-200 bg-slate-50 md:flex md:w-1/2 {panelTab === 'preview'
				? '!flex'
				: ''}"
		>
			<div class="flex items-center gap-1 border-b border-slate-200 bg-white px-3 pt-2">
				<button
					type="button"
					data-testid="right-pane-preview-tab"
					onclick={() => (rightPaneTab = 'preview')}
					class="rounded-t-md border-b-2 px-3 py-1.5 text-xs font-medium {rightPaneTab === 'preview'
						? 'border-blue-600 text-blue-700'
						: 'border-transparent text-slate-500'}">Preview</button
				>
				<button
					type="button"
					data-testid="right-pane-files-tab"
					onclick={() => (rightPaneTab = 'files')}
					class="rounded-t-md border-b-2 px-3 py-1.5 text-xs font-medium {rightPaneTab === 'files'
						? 'border-blue-600 text-blue-700'
						: 'border-transparent text-slate-500'}">Files</button
				>
			</div>

			{#if rightPaneTab === 'files'}
				<FilesPanel appId={data.app.id} />
			{:else}
				<div class="flex items-center gap-2 border-b border-slate-200 bg-white px-3 py-2">
					<span class="text-xs font-medium text-slate-500">Preview port</span>
					<input
						bind:value={previewPort}
						data-testid="preview-port-input"
						class="w-20 rounded border border-slate-300 px-2 py-1 text-xs"
					/>
					<button
						type="button"
						data-testid="open-preview"
						onclick={openPreview}
						class="rounded-md bg-slate-900 px-2.5 py-1 text-xs font-medium text-white hover:bg-slate-800"
						>Open</button
					>
				</div>
				<div class="flex flex-1 items-center justify-center">
					{#if previewSrc}
						<iframe
							src={previewSrc}
							title="Sandbox preview"
							data-testid="preview-frame"
							class="h-full w-full border-0"
						></iframe>
					{:else}
						<div class="flex max-w-xs flex-col items-center gap-3 px-4 text-center">
							<p class="text-sm text-slate-400">
								Nothing's running on port {previewPort || '8787'} yet. Ask the agent to start a dev
								server, then hit Open.
							</p>
							<button
								type="button"
								data-testid="start-dev-server"
								onclick={startDevServer}
								disabled={!ready}
								class="rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-50"
							>
								▶️ Ask agent to start dev server
							</button>
						</div>
					{/if}
				</div>
			{/if}
		</section>
		{:else}
		<section class="hidden min-w-0 flex-1 items-center justify-center p-8 md:flex" data-testid="workspace-disabled">
			<div class="max-w-lg space-y-4 text-center">
				<div class="text-3xl" aria-hidden="true">🚀</div>
				<h1 class="text-lg font-semibold text-slate-800">Coding workspace is off</h1>
				<p class="text-sm leading-relaxed text-slate-500">
					This App will not provision a sandbox or start OpenCode. Its deployed Worker remains untouched; Git repository, secrets, storage, and access rules remain available from App settings.
				</p>
				<div class="rounded-lg border border-blue-100 bg-blue-50 p-4 text-left text-xs text-blue-900">
					<p class="font-medium">Deploy an exact Git commit without the workspace</p>
					<code class="mt-2 block break-all rounded bg-white/70 p-2">POST /api/kitchen/{data.app.id}/deploy/commit</code>
					<p class="mt-2 leading-relaxed">Send a full 40-character commit SHA as <code>{'{"commit":"…"}'}</code>. The caller must be an authenticated App member with GitHub and deploy access.</p>
				</div>
				<p class="text-xs text-slate-400">Turn the workspace on in App settings to restore chat, files, preview, and workspace deploys.</p>
			</div>
		</section>
		{/if}
	</div>
</div>
