import { error, json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { getSandboxProvider } from '$lib/server/opencode/sandbox';
import { requireSandboxAccess } from '$lib/server/authz';
import { markSourceSaved } from '$lib/server/control-plane';
import { saveAppSource } from '$lib/server/app-source';
import { resolveSandboxStartOptions } from '$lib/server/sandbox-context';

// A manual checkpoint — alongside the automatic saves on deploy and sandbox
// teardown — for a chef who wants to be sure recent work is persisted right
// now (see AGENTS.md's wrapper step 3 / src/lib/server/app-source.ts).
export const POST: RequestHandler = async (event) => {
	const { db, user, app } = await requireSandboxAccess(event);
	const bucket = event.platform?.env.APP_SOURCE;
	if (!bucket) throw error(500, 'Cloudflare R2 is required for source persistence.');
	const provider = getSandboxProvider(event.platform);
	const options = await resolveSandboxStartOptions(db, app, event.platform, undefined, {
		userId: user.id,
		requestOrigin: event.url.origin
	});
	await provider.getOrCreateSandbox(app.id, options);
	await saveAppSource(bucket, app.id, provider);
	await markSourceSaved(db, app.id);
	return json({ savedAt: new Date().toISOString() });
};
