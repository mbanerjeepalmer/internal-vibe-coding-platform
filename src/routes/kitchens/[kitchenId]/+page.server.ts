import { error, fail, isHttpError, redirect } from '@sveltejs/kit';
import type { Actions, PageServerLoad } from './$types';
import {
	createApp,
	getKitchenAccess,
	getKitchenSkillIds,
	listApps,
	listKitchenMembers,
	setKitchenAgentGuidance,
	setKitchenSkills,
	updateKitchen
} from '$lib/server/control-plane';
import { getSandboxProvider, reconcileSandboxStates } from '$lib/server/opencode/sandbox';
import { resolveSandboxStartOptions } from '$lib/server/sandbox-context';
import { listKitchenSecretMetadata, saveKitchenSecret } from '$lib/server/secrets';
import { SKILL_CATALOG } from '$lib/server/skills';

const MAX_GUIDANCE_LENGTH = 12_000;

function db(platform: App.Platform | undefined) {
	if (!platform?.env.DB) throw error(500, 'Cloudflare D1 is required for the control plane.');
	return platform.env.DB;
}

async function resyncAwakeAppSandboxes(
	database: D1Database,
	kitchenId: string,
	platform: App.Platform | undefined,
	userId: string,
	requestOrigin: string
) {
	const apps = await database
		.prepare(
			`SELECT a.id, a.kitchen_id AS kitchenId, k.agent_guidance AS agentGuidance, a.current_revision AS currentRevision,
			 a.sandbox_enabled AS sandboxEnabled
			 FROM apps a JOIN kitchens k ON k.id = a.kitchen_id WHERE a.kitchen_id = ?`
		)
		.bind(kitchenId)
		.all<{ id: string; kitchenId: string; agentGuidance: string; currentRevision: string | null; sandboxEnabled: number }>();
	const enabledApps = apps.results.filter((app) => app.sandboxEnabled === 1);
	if (!enabledApps.length) return;
	const provider = getSandboxProvider(platform);
	await Promise.all(
		enabledApps.map(async (app) => {
			const awake = await provider.isSandboxAwake(app.id).catch(() => false);
			if (!awake) return;
			const options = await resolveSandboxStartOptions(
				database,
				app,
				platform,
				undefined,
				{ userId, requestOrigin }
			);
			await provider.getOrCreateSandbox(app.id, options).catch(() => {});
		})
	);
}

export const load: PageServerLoad = async ({ params, locals, platform, url }) => {
	if (!locals.user) redirect(307, `/signin?next=${encodeURIComponent(url.pathname)}`);

	const database = db(platform);
	const kitchen = await getKitchenAccess(database, locals.user.id, params.kitchenId);
	if (!kitchen) throw error(404, 'Kitchen not found, or you do not have access to it.');

	const [apps, members, skillIds, kitchenSecrets] = await Promise.all([
		listApps(database, locals.user.id, kitchen.id),
		listKitchenMembers(database, kitchen.id),
		getKitchenSkillIds(database, kitchen.id),
		kitchen.role === 'head_chef' ? listKitchenSecretMetadata(database, kitchen.id) : []
	]);
	await reconcileSandboxStates(apps, platform);

	// Only what the settings UI needs — never send the full SKILL.md content to the client.
	const skillCatalog = SKILL_CATALOG.map(({ id, name, summary }) => ({ id, name, summary }));
	return { kitchen, apps, members, user: locals.user, skillCatalog, skillIds, kitchenSecrets };
};

export const actions: Actions = {
	saveSecret: async ({ request, locals, platform, params }) => {
		if (!locals.user) return fail(401, { message: 'Sign in first.' });
		const fields = await request.formData();
		try {
			await saveKitchenSecret(
				db(platform),
				locals.user.id,
				params.kitchenId,
				String(fields.get('name') ?? '').trim(),
				String(fields.get('value') ?? ''),
				platform?.env.SECRET_ENCRYPTION_KEY,
				fields.has('agentVisible')
			);
		} catch (cause) {
			if (isHttpError(cause)) return fail(cause.status, { message: cause.body.message });
			return fail(500, { message: 'Could not save the Kitchen secret.' });
		}
		return { secretSaved: true };
	},

	createApp: async ({ request, locals, platform, params }) => {
		if (!locals.user) return fail(401, { message: 'Sign in first.' });
		const form = await request.formData();
		const name = String(form.get('name') ?? '').trim();
		if (!name) return fail(400, { message: 'App name is required.' });
		let appId: string;
		try {
			({ id: appId } = await createApp(db(platform), locals.user, params.kitchenId, name));
		} catch (err) {
			return fail(400, { message: err instanceof Error ? err.message : String(err) });
		}
		redirect(303, `/apps/${appId}`);
	},

	saveGuidance: async ({ request, locals, platform, params, url }) => {
		if (!locals.user) return fail(401, { message: 'Sign in first.' });
		const database = db(platform);
		const guidance = String((await request.formData()).get('guidance') ?? '').trim();
		if (guidance.length > MAX_GUIDANCE_LENGTH) {
			return fail(400, { message: `Guidance must be ${MAX_GUIDANCE_LENGTH} characters or fewer.` });
		}
		try {
			await setKitchenAgentGuidance(database, locals.user.id, params.kitchenId, guidance);
			await resyncAwakeAppSandboxes(database, params.kitchenId, platform, locals.user.id, url.origin);
		} catch (cause) {
			return fail(403, { message: cause instanceof Error ? cause.message : String(cause) });
		}
		return { success: true };
	},

	saveProfile: async ({ request, locals, platform, params }) => {
		if (!locals.user) return fail(401, { message: 'Sign in first.' });
		const form = await request.formData();
		const name = String(form.get('name') ?? '');
		const description = String(form.get('description') ?? '');
		try {
			await updateKitchen(db(platform), locals.user.id, params.kitchenId, { name, description });
		} catch (cause) {
			return fail(400, { message: cause instanceof Error ? cause.message : String(cause) });
		}
		return { success: true };
	},

	saveSkills: async ({ request, locals, platform, params, url }) => {
		if (!locals.user) return fail(401, { message: 'Sign in first.' });
		const database = db(platform);
		const form = await request.formData();
		const skillIds = form.getAll('skillIds').map(String);
		try {
			await setKitchenSkills(database, locals.user.id, params.kitchenId, skillIds);
			await resyncAwakeAppSandboxes(database, params.kitchenId, platform, locals.user.id, url.origin);
		} catch (cause) {
			return fail(403, { message: cause instanceof Error ? cause.message : String(cause) });
		}
		return { success: true };
	}
};
