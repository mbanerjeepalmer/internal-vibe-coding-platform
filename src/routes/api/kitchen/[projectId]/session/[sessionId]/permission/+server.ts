import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { getSandboxProvider } from '$lib/server/opencode/sandbox';
import { listPermissions } from '$lib/server/opencode/client';
import { requireActiveAppSession } from '$lib/server/authz';
import { resolveSandboxStartOptions } from '$lib/server/sandbox-context';

// opencode doesn't durably-event permission requests (they're absent from the
// SessionDurableEvent union in events.ts) — the client has to poll this while busy.
export const GET: RequestHandler = async (event) => {
	const { db, user, app } = await requireActiveAppSession(event);
	const options = await resolveSandboxStartOptions(db, app, event.platform, undefined, {
		userId: user.id,
		requestOrigin: event.url.origin
	});
	const sandbox = await getSandboxProvider(event.platform).getOrCreateSandbox(app.id, options);
	const permissions = await listPermissions(sandbox, event.params.sessionId);
	return json({ permissions });
};
