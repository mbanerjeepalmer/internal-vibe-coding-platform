import type { CloudflareCredentials } from './app-storage';
import {
	createAccessApplication,
	setAccessPolicy,
	type AccessRuleInput
} from './cloudflare-access.ts';
import { DeploymentError } from './deployment-errors.ts';
import { requirePlatformOidcConfig } from './oauth-setup.ts';
import { appHostnameForWorker, workerNameForApp } from './worker-naming.ts';

export type AccessRuleType = 'email' | 'domain';
export type AccessRule = { id: string; ruleType: AccessRuleType; value: string; createdAt: string };

export async function listAccessRules(db: D1Database, appId: string): Promise<AccessRule[]> {
	const result = await db
		.prepare(
			'SELECT id, rule_type AS ruleType, value, created_at AS createdAt FROM app_access_rules WHERE app_id = ? ORDER BY created_at'
		)
		.bind(appId)
		.all<AccessRule>();
	return result.results;
}

export async function appAccessRow(db: D1Database, appId: string) {
	return db
		.prepare(
			`SELECT name, kitchen_id AS kitchenId, cf_worker_id AS cfWorkerId, cf_access_app_id AS cfAccessAppId, subdomain
			 FROM apps WHERE id = ?`
		)
		.bind(appId)
		.first<{
			name: string;
			kitchenId: string;
			cfWorkerId: string | null;
			cfAccessAppId: string | null;
			subdomain: string | null;
		}>();
}

/** Kitchen members and organisation owners mirror getAppAccess; Executive Chefs are instance-wide. */
async function automaticAccessRules(db: D1Database, kitchenId: string): Promise<AccessRuleInput[]> {
	const result = await db
		.prepare(
			`SELECT u.email AS email FROM kitchen_memberships km
			 JOIN "user" u ON u.id = km.user_id WHERE km.kitchen_id = ?
			 UNION
			 SELECT u.email AS email FROM kitchens k
			 JOIN organisation_memberships om ON om.organisation_id = k.organisation_id AND om.role = 'owner'
			 JOIN "user" u ON u.id = om.user_id WHERE k.id = ?
			 UNION
			 SELECT u.email AS email FROM platform_admins pa
			 JOIN "user" u ON u.id = pa.user_id
			 ORDER BY email`
		)
		.bind(kitchenId, kitchenId)
		.all<{ email: string }>();
	return result.results
		.map((row) => ({
			ruleType: 'email' as const,
			value: row.email.trim().toLowerCase()
		}))
		.sort((a, b) => a.value.localeCompare(b.value));
}

async function effectiveAccessRules(db: D1Database, appId: string, kitchenId: string) {
	const [automatic, custom] = await Promise.all([
		automaticAccessRules(db, kitchenId),
		listAccessRules(db, appId)
	]);
	const combined: AccessRuleInput[] = [
		...automatic,
		...custom.map((rule) => ({ ruleType: rule.ruleType, value: rule.value }))
	];
	const seen = new Set<string>();
	return combined.filter((rule) => {
		const key = `${rule.ruleType}:${rule.value.trim().toLowerCase()}`;
		if (seen.has(key)) return false;
		seen.add(key);
		return true;
	});
}

/** Sync membership and custom rules after access-rule changes. No-ops before the first Access Application exists. */
export async function syncAccessPolicy(db: D1Database, appId: string, creds: CloudflareCredentials) {
	const app = await appAccessRow(db, appId);
	if (!app?.cfAccessAppId) return;
	const [rules, oidc] = await Promise.all([
		effectiveAccessRules(db, appId, app.kitchenId),
		requirePlatformOidcConfig(db)
	]);
	await setAccessPolicy(creds, app.cfAccessAppId, rules, {
		hostname: appHostnameForWorker(workerNameForApp(appId, app.subdomain)),
		workerId: app.cfWorkerId ?? undefined,
		identityProviderId: oidc.identityProviderId
	});
}

/**
 * Configure hostname auth before a Worker is deployed. The initial policy is
 * already restrictive, so there is no public-by-default window. Membership is
 * refreshed on every deploy and whenever an access rule changes.
 */
export async function ensureAppAccessApplication(
	db: D1Database,
	appId: string,
	creds: CloudflareCredentials
): Promise<string> {
	try {
		const app = await appAccessRow(db, appId);
		if (!app) throw new Error('App not found.');
		if (app.cfAccessAppId) {
			await syncAccessPolicy(db, appId, creds);
			return app.cfAccessAppId;
		}
		const hostname = appHostnameForWorker(workerNameForApp(appId, app.subdomain));
		const [rules, oidc] = await Promise.all([
			effectiveAccessRules(db, appId, app.kitchenId),
			requirePlatformOidcConfig(db)
		]);
		const accessAppId = await createAccessApplication(creds, {
			name: `Vibe app: ${app.name}`,
			hostname,
			rules,
			workerId: app.cfWorkerId ?? undefined,
			identityProviderId: oidc.identityProviderId
		});
		await db.prepare('UPDATE apps SET cf_access_app_id = ? WHERE id = ?').bind(accessAppId, appId).run();
		return accessAppId;
	} catch (error) {
		if (error instanceof DeploymentError) throw error;
		throw new DeploymentError(
			'Automatic authentication could not be configured. Check the Kitchen Cloudflare credential and its Access Apps and Policies Write permission. Deployment was not started.',
			502,
			'ACCESS_CONFIGURATION_FAILED'
		);
	}
}
