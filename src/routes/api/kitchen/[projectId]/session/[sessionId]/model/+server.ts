import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { getSandboxProvider } from '$lib/server/opencode/sandbox';
import { switchModel, type ModelRef } from '$lib/server/opencode/client';
import { requireActiveAppSession } from '$lib/server/authz';
import { resolveSandboxStartOptions } from '$lib/server/sandbox-context';

export const POST: RequestHandler = async (event) => {
	const { db, user, app } = await requireActiveAppSession(event);
	const options = await resolveSandboxStartOptions(db, app, event.platform, undefined, {
		userId: user.id,
		requestOrigin: event.url.origin
	});
	const sandbox = await getSandboxProvider(event.platform).getOrCreateSandbox(app.id, options);
	const { model } = (await event.request.json()) as { model: ModelRef };
	await switchModel(sandbox, event.params.sessionId, model);
	return json({ ok: true });
};
