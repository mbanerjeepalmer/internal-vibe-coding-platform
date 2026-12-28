import { test, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import {
	WORKSPACE_APP_ID,
	WORKSPACE_CHEF_TOKEN,
	WORKSPACE_DEPLOYMENT_ID,
	WORKSPACE_EXPIRED_TOKEN,
	WORKSPACE_INTERRUPTED_DEPLOYMENT_ID
} from './helpers/workspace-fixture';

const runId = Date.now().toString(36);
const commit = 'a'.repeat(40);

test('machine credentials are scoped, authorized, and revocable', async ({ page, request, browser }) => {
	const appId = WORKSPACE_APP_ID;
	const machineBase = `/api/machine/v1/apps/${appId}/deployments`;

	// Ambient browser cookies are not machine credentials.
	const cookieOnly = await request.get(machineBase);
	expect(cookieOnly.status()).toBe(401);
	expect((await cookieOnly.json()).error.code).toBe('CREDENTIAL_REQUIRED');

	await page.goto(`/apps/${appId}`);
	await page.waitForLoadState('networkidle');
	await page.getByTestId('machine-panel-toggle').click();
	const panel = page.getByTestId('machine-credentials-panel');
	await expect(panel).toBeVisible();
	await page.getByTestId('machine-credential-name').fill(`Test Mac ${runId}`);
	const createResponsePromise = page.waitForResponse(
		(response) => response.url().includes('/machine-credentials') && response.request().method() === 'POST'
	);
	await page.getByTestId('machine-credential-create').click();
	const createResponse = await createResponsePromise;
	expect(createResponse.status()).toBe(201);
	const created = await createResponse.json() as {
		token: string;
		credential: { id: string; name: string; scopes: string[] };
	};
	expect(created.token).toMatch(/^vk_machine_[A-Za-z0-9_-]{43}$/);
	expect(created.credential.scopes).toEqual(['deployments:read', 'deployments:write']);
	const tokenInput = page.getByTestId('machine-token');
	await expect(tokenInput).toHaveValue(created.token);
	expect((await panel.textContent())?.includes(created.token)).toBe(false);
	expect((await panel.textContent())?.includes('token_hash')).toBe(false);

	const auth = { authorization: `Bearer ${created.token}` };
	const listed = await request.get(machineBase, { headers: auth });
	expect(listed.ok(), await listed.text()).toBe(true);
	const listBody = (await listed.json()) as {
		deployments: Array<{ id: string; success: boolean; log?: string }>;
	};
	expect(listBody.deployments).toHaveLength(2);
	const successfulSummary = listBody.deployments.find((item) => item.id === WORKSPACE_DEPLOYMENT_ID)!;
	expect(successfulSummary.success).toBe(true);
	expect(successfulSummary.log).toBeUndefined();

	const status = await request.get(`${machineBase}/${WORKSPACE_DEPLOYMENT_ID}`, { headers: auth });
	expect(status.ok()).toBe(true);
	const statusBody = await status.json();
	expect(statusBody.commit).toBe(commit);
	expect(statusBody.log).toBe('fixture deployment');

	// Replay returns the original result even though this fixture has no
	// current deploy credentials or linked repository.
	const replay = await request.post(machineBase, {
		headers: { ...auth, 'idempotency-key': 'fixture-deployment' },
		data: { commit }
	});
	expect(replay.ok(), await replay.text()).toBe(true);
	expect((await replay.json()).id).toBe(WORKSPACE_DEPLOYMENT_ID);

	const expired = await request.get(machineBase, {
		headers: { authorization: `Bearer ${WORKSPACE_EXPIRED_TOKEN}` }
	});
	expect(expired.status()).toBe(401);
	expect((await expired.json()).error.code).toBe('CREDENTIAL_INACTIVE');

	const chefRead = await request.get(machineBase, {
		headers: { authorization: `Bearer ${WORKSPACE_CHEF_TOKEN}` }
	});
	expect(chefRead.ok()).toBe(true);
	const chefWrite = await request.post(machineBase, {
		headers: {
			authorization: `Bearer ${WORKSPACE_CHEF_TOKEN}`,
			'idempotency-key': `chef-write-${runId}`
		},
		data: { commit }
	});
	expect(chefWrite.status()).toBe(403);
	expect((await chefWrite.json()).error.code).toBe('HEAD_CHEF_REQUIRED');

	const crossApp = await request.get('/api/machine/v1/apps/00000000-0000-4000-8000-000000000999/deployments', {
		headers: auth
	});
	expect(crossApp.status()).toBe(403);
	expect((await crossApp.json()).error.code).toBe('CREDENTIAL_APP_MISMATCH');

	const missingKey = await request.post(machineBase, {
		headers: auth,
		data: { commit }
	});
	expect(missingKey.status()).toBe(400);
	expect((await missingKey.json()).error.code).toBe('IDEMPOTENCY_KEY_REQUIRED');

	// This fixture has no Kitchen deploy credentials or linked repository, so
	// the request stops before any build/runner provisioning.
	const deploy = await request.post(machineBase, {
		headers: { ...auth, 'idempotency-key': `deploy-${runId}` },
		data: { commit }
	});
	expect(deploy.status()).toBe(409);
	expect(['DEPLOY_CREDENTIALS_REQUIRED', 'SYNC_REQUIRED']).toContain((await deploy.json()).error.code);

	const readOnlyResponse = await request.post('/api/kitchen/' + appId + '/machine-credentials', {
		data: {
			name: `Read only ${runId}`,
			expiresInDays: 7,
			scopes: ['deployments:read']
		}
	});
	expect(readOnlyResponse.status()).toBe(201);
	const readOnly = await readOnlyResponse.json();
	const writeWithReadToken = await request.post(machineBase, {
		headers: {
			authorization: `Bearer ${readOnly.token}`,
			'idempotency-key': `read-only-${runId}`
		},
		data: { commit }
	});
	expect(writeWithReadToken.status()).toBe(403);
	expect((await writeWithReadToken.json()).error.code).toBe('INSUFFICIENT_SCOPE');

	const invalidExpiry = await request.post('/api/kitchen/' + appId + '/machine-credentials', {
		data: { name: 'Invalid', expiresInDays: 0, scopes: ['deployments:read'] }
	});
	expect(invalidExpiry.status()).toBe(400);
	expect((await invalidExpiry.json()).error.code).toBe('INVALID_EXPIRY');

	// Ordinary Chefs cannot issue credentials even with a valid browser session.
	const chefCookie = JSON.parse(
		await readFile(new URL('../playwright/.auth/workspace-chef-cookie.json', import.meta.url), 'utf8')
	) as { name: string; value: string };
	const chefContext = await browser.newContext({ baseURL: 'http://localhost:4173' });
	try {
		await chefContext.addCookies([{ ...chefCookie, url: 'http://localhost:4173' }]);
		const chefCreate = await chefContext.request.post(`/api/kitchen/${appId}/machine-credentials`, {
			data: { name: 'Forbidden', expiresInDays: 7, scopes: ['deployments:read'] }
		});
		expect(chefCreate.status()).toBe(403);
		expect((await chefCreate.json()).error.code).toBe('UNAUTHORIZED');
	} finally {
		await chefContext.close();
	}

	const recoverBase = `${machineBase}/${WORKSPACE_INTERRUPTED_DEPLOYMENT_ID}/recover`;
	const missingConfirmation = await request.post(recoverBase, { headers: auth, data: {} });
	expect(missingConfirmation.status()).toBe(400);
	expect((await missingConfirmation.json()).error.code).toBe('CONFIRMATION_REQUIRED');
	const recovered = await request.post(recoverBase, {
		headers: auth,
		data: { confirm: 'inspect-worker' }
	});
	expect(recovered.ok(), await recovered.text()).toBe(true);
	const recoveredBody = await recovered.json();
	expect(recoveredBody.status).toBe('unknown');
	expect(recoveredBody.deployed).toBeNull();
	const recoveredAgain = await request.post(recoverBase, {
		headers: auth,
		data: { confirm: 'inspect-worker' }
	});
	expect(recoveredAgain.status()).toBe(409);

	page.once('dialog', (dialog) => dialog.accept());
	await page.getByTestId(`machine-credential-revoke-${created.credential.id}`).click();
	await expect(page.getByTestId(`machine-credential-revoke-${created.credential.id}`)).toHaveCount(0);
	const revoked = await request.get(machineBase, { headers: auth });
	expect(revoked.status()).toBe(401);
	expect((await revoked.json()).error.code).toBe('CREDENTIAL_INACTIVE');

	const revokeReadOnly = await request.delete(`/api/kitchen/${appId}/machine-credentials`, {
		data: { credentialId: readOnly.credential.id }
	});
	expect(revokeReadOnly.ok()).toBe(true);
	const readOnlyRevoked = await request.get(machineBase, {
		headers: { authorization: `Bearer ${readOnly.token}` }
	});
	expect(readOnlyRevoked.status()).toBe(401);
});
