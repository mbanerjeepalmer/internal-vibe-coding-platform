import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { getSandboxProvider } from '$lib/server/opencode/sandbox';
import { interruptSession } from '$lib/server/opencode/client';
import { requireActiveAppSession } from '$lib/server/authz';

export const POST: RequestHandler = async (event) => {
	const { app } = await requireActiveAppSession(event);
	const sandbox = await getSandboxProvider(event.platform).getOrCreateSandbox(app.id);
	await interruptSession(sandbox, event.params.sessionId);
	return json({ ok: true });
};
