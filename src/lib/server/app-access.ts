import { error } from '@sveltejs/kit';
import { getAppAccess, type UserIdentity } from './control-plane';
import type { CloudflareCredentials } from './app-storage';
import {
	appAccessRow,
	ensureAppAccessApplication,
	syncAccessPolicy,
	type AccessRuleType
} from './app-access-policy';

export { ensureAppAccessApplication, listAccessRules } from './app-access-policy';
export type { AccessRule, AccessRuleType } from './app-access-policy';

function normalizeDomain(value: string) {
	return value.trim().toLowerCase().replace(/^@/, '').replace(/^https?:\/\//, '').replace(/\/.*$/, '');
}

export async function createAccessRule(
	db: D1Database,
	actor: UserIdentity,
	appId: string,
	input: { ruleType: AccessRuleType; value: string },
	creds: CloudflareCredentials | null
) {
	const access = await getAppAccess(db, actor.id, appId);
	if (!access) throw error(404, 'App not found.');

	if (input.ruleType !== 'email' && input.ruleType !== 'domain') throw error(400, 'Invalid rule type.');
	const value = input.ruleType === 'email' ? input.value.trim().toLowerCase() : normalizeDomain(input.value);
	if (input.ruleType === 'email' && !value.includes('@')) throw error(400, 'Enter a valid email address.');
	if (input.ruleType === 'domain' && (!value.includes('.') || value.includes('@'))) {
		throw error(400, 'Enter a valid domain, e.g. example.com.');
	}

	const app = await appAccessRow(db, appId);
	if (!app?.cfWorkerId) throw error(400, 'Deploy the app at least once before configuring access rules.');
	if (!creds) throw error(500, 'Missing CLOUDFLARE_API_TOKEN/CLOUDFLARE_ACCOUNT_ID.');

	if (!app.cfAccessAppId) await ensureAppAccessApplication(db, appId, creds);
	await db
		.prepare(
			`INSERT INTO app_access_rules (id, app_id, rule_type, value, created_by, created_at)
			 VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(app_id, rule_type, value) DO NOTHING`
		)
		.bind(crypto.randomUUID(), appId, input.ruleType, value, actor.id, new Date().toISOString())
		.run();

	await syncAccessPolicy(db, appId, creds);
}

export async function revokeAccessRule(
	db: D1Database,
	actor: UserIdentity,
	appId: string,
	ruleId: string,
	creds: CloudflareCredentials | null
) {
	const access = await getAppAccess(db, actor.id, appId);
	if (!access) throw error(404, 'App not found.');
	if (!creds) throw error(500, 'Missing CLOUDFLARE_API_TOKEN/CLOUDFLARE_ACCOUNT_ID.');

	await db.prepare('DELETE FROM app_access_rules WHERE id = ? AND app_id = ?').bind(ruleId, appId).run();
	await syncAccessPolicy(db, appId, creds);
}
