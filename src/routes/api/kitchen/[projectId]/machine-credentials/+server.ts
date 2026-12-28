import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { requireAppAccess } from '$lib/server/authz';
import {
	createMachineCredential,
	listMachineCredentials,
	MachineCredentialError,
	revokeMachineCredential
} from '$lib/server/machine-credentials';
import { machineErrorResponse } from '$lib/server/machine-route';

export const GET: RequestHandler = async (event) => {
	const { db, user, app } = await requireAppAccess(event);
	try {
		return json({ credentials: await listMachineCredentials(db, user.id, app.id) });
	} catch (error) {
		return machineErrorResponse(error);
	}
};

export const POST: RequestHandler = async (event) => {
	const { db, user, app } = await requireAppAccess(event);
	try {
		const body = (await event.request.json().catch(() => ({}))) as {
			name?: unknown;
			expiresInDays?: unknown;
			scopes?: unknown;
		};
		const result = await createMachineCredential(db, user.id, app.id, body);
		return json(result, { status: 201 });
	} catch (error) {
		return machineErrorResponse(error);
	}
};

export const DELETE: RequestHandler = async (event) => {
	const { db, user, app } = await requireAppAccess(event);
	try {
		const body = (await event.request.json().catch(() => ({}))) as { credentialId?: unknown };
		if (typeof body.credentialId !== 'string' || !body.credentialId) {
			throw new MachineCredentialError('Credential id is required.', 400, 'INVALID_CREDENTIAL');
		}
		await revokeMachineCredential(db, user.id, app.id, body.credentialId);
		return json({ ok: true });
	} catch (error) {
		return machineErrorResponse(error);
	}
};
