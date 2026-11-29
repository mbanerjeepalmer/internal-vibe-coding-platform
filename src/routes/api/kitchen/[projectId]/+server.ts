import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { getSandboxProvider } from '$lib/server/opencode/sandbox';
import { requireAppAccess } from '$lib/server/authz';
import { markSandboxDestroyed, markSourceSaved } from '$lib/server/control-plane';
import { saveAppSource } from '$lib/server/app-source';
import { saveBeforeDestroy } from '$lib/server/source-lifecycle';

// Tears down the app's sandbox entirely (kills the local process, or deletes
// the Daytona sandbox) so a fresh run starts clean. Retains the durable App
// record, per docs/05_wrapping.md's basic lifecycle.
export const DELETE: RequestHandler = async (event) => {
	const { db, app } = await requireAppAccess(event);
	const bucket = event.platform?.env.APP_SOURCE;
	if (!bucket) {
		return json({ ok: false, message: 'Source storage is unavailable. The sandbox was not destroyed.' }, { status: 503 });
	}
	try {
		await saveBeforeDestroy({
			save: async () => {
			await saveAppSource(bucket, app.id, getSandboxProvider());
			await markSourceSaved(db, app.id);
			},
			destroy: () => getSandboxProvider().destroySandbox(app.id),
			markDestroyed: () => markSandboxDestroyed(db, app.id)
		});
	} catch {
		return json({ ok: false, message: 'Could not safely save or destroy the sandbox. Check its status and try again.' }, { status: 503 });
	}
	return json({ ok: true });
};
