import { getAppAccess } from './control-plane';
import {
	findMachineCredentialByToken,
	touchMachineCredential,
	type MachineCredential,
	type MachineScope
} from './machine-credentials';
import { bearerMachineToken } from './machine-token';

export class MachineAuthError extends Error {
	readonly status: number;
	readonly code: string;

	constructor(message: string, status: number, code: string) {
		super(message);
		this.status = status;
		this.code = code;
	}
}

type MachineRequestEvent = {
	platform?: App.Platform;
	params: { appId?: string };
	request: Request;
};

/**
 * Machine routes use only this dedicated Bearer credential. Ambient Better
 * Auth cookies are deliberately ignored, and membership/role are rechecked on
 * every request so removal or demotion takes effect immediately.
 */
export async function requireMachineAccess(event: MachineRequestEvent, scope: MachineScope) {
	const db = event.platform?.env.DB;
	if (!db) throw new MachineAuthError('Cloudflare D1 is required.', 500, 'D1_REQUIRED');
	const appId = event.params.appId;
	if (!appId) throw new MachineAuthError('Missing App id.', 400, 'INVALID_APP');
	const token = bearerMachineToken(event.request.headers.get('authorization'));
	if (!token) {
		throw new MachineAuthError('A valid machine Bearer token is required.', 401, 'CREDENTIAL_REQUIRED');
	}
	const credential: MachineCredential | null = await findMachineCredentialByToken(db, token);
	if (!credential || credential.revokedAt || !validFutureDate(credential.expiresAt)) {
		throw new MachineAuthError('Machine credential is invalid, expired, or revoked.', 401, 'CREDENTIAL_INACTIVE');
	}
	if (credential.appId !== appId) {
		throw new MachineAuthError('Credential is not scoped to this App.', 403, 'CREDENTIAL_APP_MISMATCH');
	}
	if (!credential.scopes.includes(scope)) {
		throw new MachineAuthError(`Credential lacks ${scope}.`, 403, 'INSUFFICIENT_SCOPE');
	}
	const app = await getAppAccess(db, credential.userId, appId);
	if (!app) {
		throw new MachineAuthError('The credential user no longer has access to this App.', 403, 'APP_ACCESS_DENIED');
	}
	if (scope === 'deployments:write' && app.role !== 'head_chef') {
		throw new MachineAuthError('Machine deployment requires a current Head Chef.', 403, 'HEAD_CHEF_REQUIRED');
	}
	await touchMachineCredential(db, credential.id).catch(() => {});
	return { db, app, credential, user: { id: credential.userId } };
}

function validFutureDate(value: string) {
	const timestamp = Date.parse(value);
	return Number.isFinite(timestamp) && timestamp > Date.now();
}
