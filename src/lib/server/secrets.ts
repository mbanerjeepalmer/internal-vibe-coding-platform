import { error } from '@sveltejs/kit';

async function appAccess(db: D1Database, userId: string, appId: string) {
	const { getAppAccess } = await import('./control-plane.ts');
	return getAppAccess(db, userId, appId);
}

export type SecretScope = 'kitchen' | 'app';
export type SecretMetadata = {
	id: string;
	name: string;
	scope: SecretScope;
	createdAt: string;
	updatedAt: string;
	overridesKitchenSecret?: boolean;
	/** Whether this secret is forwarded into the coding agent's sandbox as an
	 * environment variable. false = platform-operational only (e.g. a deploy
	 * credential) — never reaches the agent's shell. */
	agentVisible: boolean;
};

const namePattern = /^[A-Z][A-Z0-9_]{0,127}$/;
const PLATFORM_CREDENTIAL_NAMES = new Set(['CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_ACCOUNT_ID']);
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function requireKey(key: string | undefined) {
	if (!key) throw error(503, 'Secret management is not configured. Set SECRET_ENCRYPTION_KEY on the Worker.');
	return key;
}

async function encryptionKey(material: string) {
	const digest = await crypto.subtle.digest('SHA-256', encoder.encode(material));
	return crypto.subtle.importKey('raw', digest, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

function encode(bytes: ArrayBuffer | ArrayBufferView) {
	const raw = bytes instanceof ArrayBuffer
		? new Uint8Array(bytes)
		: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	return btoa(String.fromCharCode(...raw));
}

function decode(value: string) {
	return Uint8Array.from(atob(value), (char) => char.charCodeAt(0));
}

async function encrypt(value: string, keyMaterial: string) {
	const iv = crypto.getRandomValues(new Uint8Array(12));
	const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await encryptionKey(keyMaterial), encoder.encode(value));
	return { ciphertext: encode(ciphertext), iv: encode(iv) };
}

async function decryptRows(rows: { name: string; ciphertext: string; iv: string }[], key: string) {
	const values: Record<string, string> = {};
	for (const row of rows) {
		const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: decode(row.iv) }, await encryptionKey(key), decode(row.ciphertext));
		values[row.name] = decoder.decode(plain);
	}
	return values;
}

/**
 * Secrets forwarded into the coding agent's sandbox as environment variables
 * — only ones marked `agent_visible` (the default). Values only cross this
 * boundary for an authorised operation; metadata is always value-free.
 */
export async function effectiveAppSecrets(db: D1Database, appId: string, keyMaterial: string | undefined) {
	const key = requireKey(keyMaterial);
	const app = await db.prepare('SELECT kitchen_id AS kitchenId FROM apps WHERE id = ?').bind(appId).first<{ kitchenId: string }>();
	if (!app) throw new Error('App not found.');
	const rows = await db.prepare(
		`SELECT name, ciphertext, iv FROM secrets WHERE kitchen_id = ? AND agent_visible = 1
		 UNION ALL SELECT name, ciphertext, iv FROM secrets WHERE app_id = ? AND agent_visible = 1`
	).bind(app.kitchenId, appId).all<{ name: string; ciphertext: string; iv: string }>();
	return decryptRows(rows.results, key);
}

/**
 * Resolve the complete runtime environment for an App's deployed Worker.
 * Unlike the legacy sandbox helper, `agent_visible` has no effect here:
 * runtime injection is reconciled by the platform after deployment, and App
 * values deterministically override same-name Kitchen values.
 */
export async function effectiveRuntimeSecrets(db: D1Database, appId: string, keyMaterial: string | undefined) {
	const key = requireKey(keyMaterial);
	const app = await db.prepare('SELECT kitchen_id AS kitchenId FROM apps WHERE id = ?').bind(appId).first<{ kitchenId: string }>();
	if (!app) throw new Error('App not found.');
	const [kitchenRows, appRows] = await Promise.all([
		db.prepare('SELECT name, ciphertext, iv FROM secrets WHERE kitchen_id = ?').bind(app.kitchenId).all<{ name: string; ciphertext: string; iv: string }>(),
		db.prepare('SELECT name, ciphertext, iv FROM secrets WHERE app_id = ?').bind(appId).all<{ name: string; ciphertext: string; iv: string }>()
	]);
	const [kitchen, own] = await Promise.all([
		decryptRows(kitchenRows.results, key),
		decryptRows(appRows.results, key)
	]);
	const runtime = { ...kitchen, ...own };
	for (const name of PLATFORM_CREDENTIAL_NAMES) delete runtime[name];
	return runtime;
}

/**
 * Every secret on a Kitchen, regardless of `agent_visible` — for
 * platform-operational server code (e.g. the deploy route) that runs outside
 * the agent's sandbox entirely and so can safely see a deploy-only secret.
 * Never call this to build the sandbox's environment.
 */
export async function effectiveKitchenSecrets(db: D1Database, kitchenId: string, keyMaterial: string | undefined) {
	const key = requireKey(keyMaterial);
	const rows = await db.prepare('SELECT name, ciphertext, iv FROM secrets WHERE kitchen_id = ?').bind(kitchenId).all<{
		name: string;
		ciphertext: string;
		iv: string;
	}>();
	return decryptRows(rows.results, key);
}

export async function listKitchenSecretMetadata(db: D1Database, kitchenId: string) {
	const { results } = await db.prepare(
		'SELECT id, name, agent_visible AS agentVisible, created_at AS createdAt, updated_at AS updatedAt FROM secrets WHERE kitchen_id = ? ORDER BY name'
	).bind(kitchenId).all<Omit<SecretMetadata, 'scope'>>();
	return results.map((secret) => ({ ...secret, scope: 'kitchen' as const, agentVisible: Boolean(secret.agentVisible) }));
}

export async function saveKitchenSecret(
	db: D1Database,
	userId: string,
	kitchenId: string,
	name: string,
	value: string,
	keyMaterial: string | undefined,
	agentVisible: boolean
) {
	const { getKitchenAccess } = await import('./control-plane.ts');
	const kitchen = await getKitchenAccess(db, userId, kitchenId);
	if (!kitchen || kitchen.role !== 'head_chef') throw error(403, 'Only a Head Chef can manage Kitchen secrets.');
	validateSecret('kitchen', name, value, agentVisible);
	return writeSecret(db, userId, kitchen.id, 'kitchen', name, value, keyMaterial, agentVisible);
}

export async function listAppSecrets(db: D1Database, userId: string, appId: string) {
	const app = await appAccess(db, userId, appId);
	if (!app) throw error(404, 'App not found.');
	const [kitchen, own] = await Promise.all([
		listKitchenSecretMetadata(db, app.kitchenId),
		db.prepare('SELECT id, name, agent_visible AS agentVisible, created_at AS createdAt, updated_at AS updatedAt FROM secrets WHERE app_id = ? ORDER BY name').bind(appId).all<Omit<SecretMetadata, 'scope'>>()
	]);
	const kitchenNames = new Set(kitchen.map((secret) => secret.name));
	return {
		app,
		kitchen,
		appSecrets: own.results.map((secret) => ({
			...secret,
			scope: 'app' as const,
			agentVisible: Boolean(secret.agentVisible),
			overridesKitchenSecret: kitchenNames.has(secret.name)
		}))
	};
}

export async function saveSecret(
	db: D1Database,
	userId: string,
	appId: string,
	scope: SecretScope,
	name: string,
	value: string,
	keyMaterial: string | undefined,
	agentVisible = true
) {
	validateSecret(scope, name, value, agentVisible);
	const app = await appAccess(db, userId, appId);
	if (!app) throw error(404, 'App not found.');
	if (scope === 'kitchen' && app.role !== 'head_chef') throw error(403, 'Only a Head Chef can manage Kitchen secrets.');
	return writeSecret(db, userId, scope === 'kitchen' ? app.kitchenId : appId, scope, name, value, keyMaterial, agentVisible);
}

function validateSecret(scope: SecretScope, name: string, value: string, agentVisible: boolean) {
	if (!namePattern.test(name)) throw error(400, 'Secret names must be uppercase environment-variable names.');
	if (PLATFORM_CREDENTIAL_NAMES.has(name) && (scope !== 'kitchen' || agentVisible)) {
		throw error(400, `${name} is reserved for platform deployment credentials; store it only as a Kitchen deploy-only secret.`);
	}
	if (!value) throw error(400, 'Enter a secret value.');
}

async function writeSecret(
	db: D1Database,
	userId: string,
	scopeId: string,
	scope: SecretScope,
	name: string,
	value: string,
	keyMaterial: string | undefined,
	agentVisible: boolean
) {
	const encrypted = await encrypt(value, requireKey(keyMaterial));
	const timestamp = new Date().toISOString();
	const scopeColumn = scope === 'kitchen' ? 'kitchen_id' : 'app_id';
	await db.prepare(
		`INSERT INTO secrets (id, ${scopeColumn}, name, ciphertext, iv, agent_visible, created_by, created_at, updated_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
		 ON CONFLICT(${scopeColumn}, name) DO UPDATE SET ciphertext = excluded.ciphertext, iv = excluded.iv, agent_visible = excluded.agent_visible, updated_at = excluded.updated_at`
	).bind(crypto.randomUUID(), scopeId, name, encrypted.ciphertext, encrypted.iv, agentVisible ? 1 : 0, userId, timestamp, timestamp).run();
	return { scope, name };
}

export async function deleteSecret(db: D1Database, userId: string, appId: string, scope: SecretScope, name: string) {
	const app = await appAccess(db, userId, appId);
	if (!app) throw error(404, 'App not found.');
	if (scope === 'kitchen' && app.role !== 'head_chef') throw error(403, 'Only a Head Chef can manage Kitchen secrets.');
	await db.prepare(`DELETE FROM secrets WHERE ${scope === 'kitchen' ? 'kitchen_id' : 'app_id'} = ? AND name = ?`)
		.bind(scope === 'kitchen' ? app.kitchenId : appId, name).run();
}
