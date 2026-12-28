import { getAppAccess, getKitchenAccess } from './control-plane';
import { generateMachineToken, hashMachineToken } from './machine-token';

export const MACHINE_SCOPES = ['deployments:read', 'deployments:write'] as const;
export type MachineScope = (typeof MACHINE_SCOPES)[number];

export type MachineCredential = {
	id: string;
	appId: string;
	userId: string;
	name: string;
	scopes: MachineScope[];
	createdAt: string;
	expiresAt: string;
	revokedAt: string | null;
	lastUsedAt: string | null;
};

export class MachineCredentialError extends Error {
	readonly status: number;
	readonly code: string;

	constructor(message: string, status: number, code: string) {
		super(message);
		this.status = status;
		this.code = code;
	}
}

type CredentialRow = {
	id: string;
	appId: string;
	userId: string;
	name: string;
	scopes: string;
	createdAt: string;
	expiresAt: string;
	revokedAt: string | null;
	lastUsedAt: string | null;
};

const credentialSelect = `
	SELECT id, app_id AS appId, user_id AS userId, name, scopes,
	 created_at AS createdAt, expires_at AS expiresAt, revoked_at AS revokedAt,
	 last_used_at AS lastUsedAt
	FROM machine_credentials`;

export function parseMachineScopes(value: string): MachineScope[] {
	try {
		const parsed = JSON.parse(value) as unknown;
		if (!Array.isArray(parsed)) return [];
		return MACHINE_SCOPES.filter((scope) => parsed.includes(scope));
	} catch {
		return [];
	}
}

function view(row: CredentialRow): MachineCredential {
	return { ...row, scopes: parseMachineScopes(row.scopes) };
}

async function headChefAccess(db: D1Database, actorId: string, appId: string) {
	const app = await getAppAccess(db, actorId, appId);
	if (!app) throw new MachineCredentialError('App not found.', 404, 'NOT_FOUND');
	if (app.role !== 'head_chef') {
		throw new MachineCredentialError('Only the Head Chef can manage machine credentials.', 403, 'UNAUTHORIZED');
	}
	const kitchen = await getKitchenAccess(db, actorId, app.kitchenId);
	return { app, kitchen };
}

function activityStatement(
	db: D1Database,
	organisationId: string,
	actorId: string,
	credentialId: string,
	action: string
) {
	return db
		.prepare(
			`INSERT INTO activity_events
			 (id, organisation_id, actor_id, resource_type, resource_id, action, created_at)
			 VALUES (?, ?, ?, 'machine_credential', ?, ?, ?)`
		)
		.bind(crypto.randomUUID(), organisationId, actorId, credentialId, action, new Date().toISOString());
}

export async function listMachineCredentials(db: D1Database, actorId: string, appId: string) {
	await headChefAccess(db, actorId, appId);
	const result = await db
		.prepare(`${credentialSelect} WHERE app_id = ? ORDER BY created_at DESC`)
		.bind(appId)
		.all<CredentialRow>();
	return result.results.map(view);
}

export async function createMachineCredential(
	db: D1Database,
	actorId: string,
	appId: string,
	input: { name?: unknown; expiresInDays?: unknown; scopes?: unknown }
) {
	const { kitchen } = await headChefAccess(db, actorId, appId);
	const name = typeof input.name === 'string' ? input.name.trim() : '';
	if (!name || name.length > 80) {
		throw new MachineCredentialError('Enter a credential name between 1 and 80 characters.', 400, 'INVALID_NAME');
	}
	const expiresInDays = Number(input.expiresInDays);
	if (!Number.isInteger(expiresInDays) || expiresInDays < 1 || expiresInDays > 90) {
		throw new MachineCredentialError('Expiry must be a whole number of days between 1 and 90.', 400, 'INVALID_EXPIRY');
	}
	const scopes = MACHINE_SCOPES.filter(
		(scope) => Array.isArray(input.scopes) && input.scopes.includes(scope)
	);
	if (!scopes.length) {
		throw new MachineCredentialError('Select at least one deployment scope.', 400, 'INVALID_SCOPES');
	}

	const id = crypto.randomUUID();
	const createdAt = new Date().toISOString();
	const expiresAt = new Date(Date.now() + expiresInDays * 86_400_000).toISOString();
	const { token, tokenHash } = await generateMachineToken();
	const insert = db
		.prepare(
			`INSERT INTO machine_credentials
			 (id, app_id, user_id, name, token_hash, scopes, created_at, expires_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
		)
		.bind(id, appId, actorId, name, tokenHash, JSON.stringify(scopes), createdAt, expiresAt);
	if (kitchen) {
		await db.batch([insert, activityStatement(db, kitchen.organisationId, actorId, id, 'created')]);
	} else {
		await insert.run();
	}
	const credential = await db
		.prepare(`${credentialSelect} WHERE id = ?`)
		.bind(id)
		.first<CredentialRow>();
	if (!credential) throw new Error('Created machine credential could not be reloaded.');
	return { token, credential: view(credential) };
}

export async function revokeMachineCredential(db: D1Database, actorId: string, appId: string, credentialId: string) {
	const { kitchen } = await headChefAccess(db, actorId, appId);
	const timestamp = new Date().toISOString();
	const update = db
		.prepare(
			`UPDATE machine_credentials SET revoked_at = ?
			 WHERE id = ? AND app_id = ? AND revoked_at IS NULL`
		)
		.bind(timestamp, credentialId, appId);
	const statements = [update];
	if (kitchen) {
		statements.push(
			db.prepare(
				`INSERT INTO activity_events
				 (id, organisation_id, actor_id, resource_type, resource_id, action, created_at)
				 SELECT ?, ?, ?, 'machine_credential', ?, ?, ?
				 WHERE EXISTS (
				   SELECT 1 FROM machine_credentials
				   WHERE id = ? AND app_id = ? AND revoked_at = ?
				 )`
			).bind(
				crypto.randomUUID(),
				kitchen.organisationId,
				actorId,
				credentialId,
				'revoked',
				timestamp,
				credentialId,
				appId,
				timestamp
			)
		);
	}
	const [result] = await db.batch(statements);
	if (result.meta.changes !== 1) {
		throw new MachineCredentialError('Active machine credential not found.', 404, 'NOT_FOUND');
	}
}

/** Internal authentication lookup. The plaintext token is never returned. */
export async function findMachineCredentialByToken(db: D1Database, token: string) {
	const tokenHash = await hashMachineToken(token);
	const row = await db
		.prepare(`${credentialSelect} WHERE token_hash = ?`)
		.bind(tokenHash)
		.first<CredentialRow>();
	return row ? view(row) : null;
}

export async function touchMachineCredential(db: D1Database, credentialId: string) {
	await db
		.prepare('UPDATE machine_credentials SET last_used_at = ? WHERE id = ?')
		.bind(new Date().toISOString(), credentialId)
		.run();
}
