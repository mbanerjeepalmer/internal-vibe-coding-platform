<script lang="ts">
	import { authClient } from '$lib/auth-client';
	import type { PageData } from './$types';

	let { data }: { data: PageData } = $props();
	let busy = $state(false);
	let errorMessage = $state('');

	async function respond(accept: boolean) {
		busy = true;
		errorMessage = '';
		const { error } = await authClient.oauth2.consent({
			accept,
			scope: data.scopes.join(' ')
		});
		if (error) {
			errorMessage = error.message ?? 'Could not save this authorization choice.';
			busy = false;
		}
	}
</script>

<div class="mx-auto flex min-h-screen max-w-md flex-col justify-center px-4 py-12">
	<div class="rounded-xl border border-stone-200 bg-white p-8 shadow-sm">
		<p class="mb-1 text-2xl">🍳</p>
		<h1 class="mb-2 text-lg font-semibold text-stone-900">Continue with Vibe Kitchen</h1>
		<p class="mb-4 text-sm text-stone-600">
			<strong>{data.clientName}</strong> is asking to use your Vibe Kitchen identity.
		</p>
		<dl class="mb-5 space-y-2 rounded-lg bg-stone-50 p-4 text-xs text-stone-600">
			<div>
				<dt class="font-medium text-stone-800">Redirect destination</dt>
				<dd class="mt-0.5 break-all">{data.redirectDisplay}</dd>
			</div>
			<div>
				<dt class="font-medium text-stone-800">Requested access</dt>
				<dd class="mt-0.5">{data.scopes.join(', ')}</dd>
			</div>
		</dl>
		<p class="mb-5 text-xs text-stone-500">
			Only continue if you recognise this request and destination. Your Vibe Kitchen password or magic-link token is never shared with the client.
		</p>
		{#if errorMessage}<p class="mb-3 text-xs text-red-600">{errorMessage}</p>{/if}
		<div class="flex gap-3">
			<button
				type="button"
				disabled={busy}
				onclick={() => respond(true)}
				class="flex-1 rounded-md bg-amber-600 px-4 py-2 text-sm font-medium text-white hover:bg-amber-700 disabled:opacity-50"
			>
				Allow
			</button>
			<button
				type="button"
				disabled={busy}
				onclick={() => respond(false)}
				class="flex-1 rounded-md border border-stone-300 px-4 py-2 text-sm font-medium text-stone-700 hover:bg-stone-50 disabled:opacity-50"
			>
				Deny
			</button>
		</div>
	</div>
</div>
