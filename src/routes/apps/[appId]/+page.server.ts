import { error, fail, redirect } from '@sveltejs/kit';
import type { Actions, PageServerLoad } from './$types';
import {
	getAppAccess,
	getAppSkillOverrides,
	getKitchenSkillIds,
	renameApp,
	setAppSubdomain,
	setAppSandboxEnabled,
	setAppSkillOverride
} from '$lib/server/control-plane';
import { SKILL_CATALOG } from '$lib/server/skills';

export const load: PageServerLoad = async ({ params, locals, platform, url }) => {
	if (!locals.user) redirect(307, `/signin?next=${encodeURIComponent(url.pathname)}`);

	const db = platform?.env.DB;
	if (!db) throw error(500, 'Cloudflare D1 is required for the control plane.');

	const app = await getAppAccess(db, locals.user.id, params.appId);
	if (!app) throw error(404, 'App not found, or you do not have access to it.');

	const [kitchenSkillIds, appSkillOverrides] = await Promise.all([
		getKitchenSkillIds(db, app.kitchenId),
		getAppSkillOverrides(db, app.id)
	]);
	const skillCatalog = SKILL_CATALOG.map(({ id, name, summary }) => ({ id, name, summary }));

	return { app, user: locals.user, skillCatalog, kitchenSkillIds, appSkillOverrides };
};

export const actions: Actions = {
	setSubdomain: async ({ request, locals, platform, params }) => {
		if (!locals.user) return fail(401, { message: 'Sign in first.' });
		const db = platform?.env.DB;
		if (!db) return fail(500, { message: 'Cloudflare D1 is required for the control plane.' });
		const form = await request.formData();
		try {
			const subdomain = await setAppSubdomain(db, locals.user, params.appId, String(form.get('subdomain') ?? ''));
			return { subdomainSaved: true, subdomain };
		} catch (err) {
			return fail(400, { message: err instanceof Error ? err.message : String(err) });
		}
	},

	setSandboxEnabled: async ({ request, locals, platform, params }) => {
		if (!locals.user) return fail(401, { message: 'Sign in first.' });
		const db = platform?.env.DB;
		if (!db) return fail(500, { message: 'Cloudflare D1 is required for the control plane.' });
		const form = await request.formData();
		const value = String(form.get('enabled') ?? '');
		if (value !== 'true' && value !== 'false') return fail(400, { message: 'Invalid workspace setting.' });
		const app = await getAppAccess(db, locals.user.id, params.appId);
		if (!app) return fail(404, { message: 'App not found, or you do not have access to it.' });
		if (app.role !== 'head_chef') return fail(403, { message: 'Only the Head Chef can change this App\'s coding workspace.' });
		try {
			await setAppSandboxEnabled(db, locals.user.id, params.appId, value === 'true');
		} catch (err) {
			return fail(400, { message: err instanceof Error ? err.message : String(err) });
		}
		return { success: true, sandboxEnabled: value === 'true' };
	},

	rename: async ({ request, locals, platform, params }) => {
		if (!locals.user) return fail(401, { message: 'Sign in first.' });
		const db = platform?.env.DB;
		if (!db) return fail(500, { message: 'Cloudflare D1 is required for the control plane.' });
		const form = await request.formData();
		const name = String(form.get('name') ?? '');
		try {
			await renameApp(db, locals.user, params.appId, name);
		} catch (err) {
			return fail(400, { message: err instanceof Error ? err.message : String(err) });
		}
		return { success: true };
	},

	saveAppSkill: async ({ request, locals, platform, params, url }) => {
		if (!locals.user) return fail(401, { message: 'Sign in first.' });
		const db = platform?.env.DB;
		if (!db) return fail(500, { message: 'Cloudflare D1 is required for the control plane.' });
		const form = await request.formData();
		const skillId = String(form.get('skillId') ?? '');
		const value = String(form.get('value') ?? 'inherit');
		const enabled = value === 'on' ? true : value === 'off' ? false : null;
		try {
			const app = await getAppAccess(db, locals.user.id, params.appId);
			if (!app) return fail(404, { message: 'App not found, or you do not have access to it.' });
			await setAppSkillOverride(db, locals.user.id, params.appId, skillId, enabled);
			if (app.sandboxEnabled) {
				// Best-effort: if the sandbox is already awake, resync skills now so the
				// next agent turn sees the override without waiting for a fresh provision.
				const { getSandboxProvider } = await import('$lib/server/opencode/sandbox');
				const { resolveSandboxStartOptions } = await import('$lib/server/sandbox-context');
				const provider = getSandboxProvider(platform);
				if (await provider.isSandboxAwake(params.appId).catch(() => false)) {
					const options = await resolveSandboxStartOptions(db, app, platform, undefined, {
						userId: locals.user.id,
						requestOrigin: url.origin
					});
					await provider.getOrCreateSandbox(params.appId, options).catch(() => {});
				}
			}
		} catch (err) {
			return fail(400, { message: err instanceof Error ? err.message : String(err) });
		}
		return { success: true };
	}
};
