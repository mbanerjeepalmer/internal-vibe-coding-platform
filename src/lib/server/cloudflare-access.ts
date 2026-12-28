import type { CloudflareCredentials } from './app-storage';

export type AccessRuleInput = { ruleType: 'email' | 'domain'; value: string };
export type AccessTarget = { hostname: string; workerId?: string; identityProviderId?: string };

type CloudflareResponse<T> = { success: boolean; result?: T; errors?: Array<{ message?: string }> };

function apiUrl(creds: CloudflareCredentials, path: string) {
	return `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(creds.CLOUDFLARE_ACCOUNT_ID)}${path}`;
}

async function cloudflare<T>(creds: CloudflareCredentials, path: string, init?: RequestInit): Promise<T> {
	const response = await fetch(apiUrl(creds, path), {
		...init,
		headers: { Authorization: `Bearer ${creds.CLOUDFLARE_API_TOKEN}`, ...init?.headers }
	});
	const body = (await response.json()) as CloudflareResponse<T>;
	if (!response.ok || !body.success || body.result === undefined) {
		throw new Error(body.errors?.[0]?.message ?? `Cloudflare Access request failed (${response.status}).`);
	}
	return body.result;
}

/** Look up the immutable Worker tag cached for Access compatibility and App status. */
export async function getWorkerScriptId(creds: CloudflareCredentials, scriptName: string): Promise<string | null> {
	const scripts = await cloudflare<Array<{ id: string; tag?: string }>>(creds, '/workers/scripts?per_page=100');
	return scripts.find((script) => script.id === scriptName)?.tag ?? null;
}

/** Empty rule sets fail closed rather than accidentally making an App public. */
function rulesToPolicy(rules: AccessRuleInput[]) {
	if (rules.length === 0) {
		return [{ name: 'No authorised users', decision: 'deny' as const, include: [{ everyone: {} }] }];
	}
	const include = rules.map((rule) =>
		rule.ruleType === 'email' ? { email: { email: rule.value } } : { email_domain: { domain: rule.value } }
	);
	return [{ name: 'App access rules', decision: 'allow' as const, include }];
}

/** The health endpoint remains public so the control plane can smoke-test deploys. */
function publicDestination(hostname: string) {
	return {
		type: 'public' as const,
		uri: hostname,
		overrides: [{ behavior: 'public' as const, path_pattern: '/health' }]
	};
}

function destinationsWithTarget(current: Record<string, unknown>, target: AccessTarget) {
	const existing = Array.isArray(current.destinations) ? current.destinations : [];
	const preserved = existing.filter((destination) => {
		if (!destination || typeof destination !== 'object' || Array.isArray(destination)) return true;
		const candidate = destination as Record<string, unknown>;
		if (candidate.type === 'public' && candidate.uri === target.hostname) return false;
		if (target.workerId && candidate.type === 'worker' && candidate.worker_id === target.workerId) return false;
		return true;
	});
	return [
		...preserved,
		publicDestination(target.hostname),
		...(target.workerId ? [{ type: 'worker' as const, worker_id: target.workerId }] : [])
	];
}

/** Create a hostname-protected Access Application with its policy already in place. */
export async function createAccessApplication(
	creds: CloudflareCredentials,
	options: { name: string; hostname: string; rules: AccessRuleInput[]; workerId?: string; identityProviderId?: string }
): Promise<string> {
	const created = await cloudflare<{ id: string }>(creds, '/access/apps', {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({
			name: options.name,
			type: 'self_hosted',
			domain: options.hostname,
			destinations: [
				publicDestination(options.hostname),
				...(options.workerId ? [{ type: 'worker' as const, worker_id: options.workerId }] : [])
			],
			session_duration: '24h',
			allowed_idps: options.identityProviderId ? [options.identityProviderId] : undefined,
			policies: rulesToPolicy(options.rules)
		})
	});
	return created.id;
}

/**
 * Replace the allow-list and, when supplied, converge the public hostname.
 * Existing Worker destinations are preserved so older workers.dev routes do not
 * lose their protection while a deployment is in progress. Read-modify-write
 * preserves session duration and other unrelated application fields.
 */
export async function setAccessPolicy(
	creds: CloudflareCredentials,
	accessAppId: string,
	rules: AccessRuleInput[],
	target?: AccessTarget
) {
	const current = await cloudflare<Record<string, unknown>>(creds, `/access/apps/${encodeURIComponent(accessAppId)}`);
	const targetFields = target
		? {
				domain: target.hostname,
				destinations: destinationsWithTarget(current, target),
				...(target.identityProviderId ? { allowed_idps: [target.identityProviderId] } : {})
			}
		: {};
	await cloudflare(creds, `/access/apps/${encodeURIComponent(accessAppId)}`, {
		method: 'PUT',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ ...current, ...targetFields, policies: rulesToPolicy(rules) })
	});
}
