import { error } from '@sveltejs/kit';
import { getAppAccess } from './control-plane';

/**
 * Every /api/kitchen/[projectId]/** route is called directly by the browser
 * with a raw route id, so this is the actual enforcement boundary (see
 * docs/05_wrapping.md's "Enforcement boundary" section) — the id must never
 * be trusted as authority on its own.
 */
export async function requireAppAccess(event: {
	platform?: App.Platform;
	locals: App.Locals;
	params: { projectId?: string };
}) {
	const db = event.platform?.env.DB;
	if (!db) throw error(500, 'Cloudflare D1 is required for the control plane.');
	if (!event.locals.user) throw error(401, 'Sign in required.');
	const appId = event.params.projectId;
	if (!appId) throw error(400, 'Missing app id.');
	const app = await getAppAccess(db, event.locals.user.id, appId);
	if (!app) throw error(404, 'App not found.');
	return { db, user: event.locals.user, app };
}

export const SANDBOX_DISABLED_MESSAGE =
	'Coding workspace is disabled for this App. Enable it before using the sandbox or coding agent.';

/** Enforces the per-App switch at the API boundary, not only in the UI. */
export function assertSandboxEnabled(app: { sandboxEnabled: boolean | number }) {
	if (app.sandboxEnabled === false || app.sandboxEnabled === 0) {
		throw error(409, SANDBOX_DISABLED_MESSAGE);
	}
}

/** Access for routes that can provision or operate an App's editor sandbox. */
export async function requireSandboxAccess(event: {
	platform?: App.Platform;
	locals: App.Locals;
	params: { projectId?: string };
}) {
	const access = await requireAppAccess(event);
	assertSandboxEnabled(access.app);
	return access;
}

/**
 * An OpenCode session id is an identifier, not authority.  Every session
 * endpoint is restricted to the App's one shared, server-recorded session so
 * chefs cannot use a guessed id to reach a different conversation.
 */
export async function requireActiveAppSession(event: {
	platform?: App.Platform;
	locals: App.Locals;
	params: { projectId?: string; sessionId?: string };
}) {
	const access = await requireSandboxAccess(event);
	if (!access.app.opencodeSessionId || access.app.opencodeSessionId !== event.params.sessionId) {
		throw error(404, 'OpenCode conversation not found.');
	}
	return access;
}
