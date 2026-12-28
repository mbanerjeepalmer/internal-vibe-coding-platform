import { test, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { WORKSPACE_APP_ID } from './helpers/workspace-fixture';

// Exercises the feature switch through the real App page and then bypasses the
// UI for the API boundary. The exact-commit request uses a fresh App with no
// linked repository, so it cannot deploy anything; it only proves that the
// deployment-only route remains reachable while the workspace is disabled.
test.describe.configure({ mode: 'serial' });

const runId = Date.now().toString(36);

test('a Head Chef can disable an App workspace without disabling exact-commit deployment', async ({ page, request }) => {
	const kitchenName = `Workspace Kitchen ${runId}`;
	const appName = `Workspace App ${runId}`;

	await page.goto('/home');
	await expect(async () => {
		await page.getByRole('button', { name: '+ New Kitchen' }).click();
		await expect(page.getByPlaceholder('Kitchen name')).toBeVisible({ timeout: 1000 });
	}).toPass({ timeout: 10000 });
	await page.getByPlaceholder('Kitchen name').fill(kitchenName);
	await page.getByRole('button', { name: 'Create' }).click();
	await page.getByRole('link', { name: kitchenName }).click();
	await expect(page).toHaveURL(/\/kitchens\//);

	await expect(async () => {
		await page.getByRole('button', { name: '+ New app' }).click();
		await expect(page.getByPlaceholder('App name')).toBeVisible({ timeout: 1000 });
	}).toPass({ timeout: 10000 });
	await page.getByPlaceholder('App name').fill(appName);
	await page.getByRole('button', { name: 'Create' }).click();
	await expect(page).toHaveURL(/\/apps\//);
	const appId = new URL(page.url()).pathname.split('/apps/')[1];

	const toggle = page.getByTestId('sandbox-enabled');
	await expect(toggle).toBeChecked();
	const disableResponse = page.waitForResponse(
		(response) => response.url().includes('?/setSandboxEnabled') && response.request().method() === 'POST'
	);
	await toggle.uncheck();
	expect((await disableResponse).ok()).toBe(true);
	await expect(toggle).not.toBeChecked();
	await expect(page.getByTestId('workspace-disabled')).toBeVisible();
	await expect(page.getByTestId('deploy-project')).toHaveCount(0);
	await expect(page.getByTestId('save-source')).toHaveCount(0);
	await expect(page.getByTestId('app-skills-toggle')).toHaveCount(0);
	await expect(page.getByTestId('git-panel-toggle')).toBeVisible();
	await expect(page.getByTestId('destroy-sandbox')).toBeVisible();

	// A deployment-only page load must not call the routes that provision a
	// sandbox. Listen across a reload, when all client state is recreated.
	const startupRequests: string[] = [];
	const onRequest = (req: import('@playwright/test').Request) => {
		if (/\/api\/kitchen\/[^/]+\/(models|session)$/.test(new URL(req.url()).pathname)) {
			startupRequests.push(req.url());
		}
	};
	page.on('request', onRequest);
	await page.reload();
	await expect(page.getByTestId('workspace-disabled')).toBeVisible();
	await expect(page.getByTestId('sandbox-enabled')).not.toBeChecked();
	await page.waitForTimeout(500);
	page.off('request', onRequest);
	expect(startupRequests).toEqual([]);

	const blocked = await Promise.all([
		request.get(`/api/kitchen/${appId}/models`),
		request.post(`/api/kitchen/${appId}/session`, { data: {} }),
		request.get(`/api/kitchen/${appId}/files`),
		request.post(`/api/kitchen/${appId}/source`),
		request.post(`/api/kitchen/${appId}/deploy`, { data: {} }),
		request.get(`/api/kitchen/${appId}/preview/8787/`),
		request.post(`/api/kitchen/${appId}/git`, { data: { action: 'pull' } }),
		request.post(`/api/kitchen/${appId}/session/not-a-session/prompt`, { data: { text: 'hello' } })
	]);
	for (const response of blocked) {
		expect(response.status(), await response.text()).toBe(409);
		expect(await response.text()).toContain('Coding workspace is disabled');
	}

	// Metadata and deployment-only routes deliberately remain available.
	expect((await request.get(`/api/kitchen/${appId}/git`)).ok()).toBe(true);
	expect((await request.get(`/api/kitchen/${appId}/access-rules`)).ok()).toBe(true);
	const exact = await request.post(`/api/kitchen/${appId}/deploy/commit`, {
		data: { commit: 'a'.repeat(40) }
	});
	const exactBody = (await exact.json()) as { code?: string; message?: string };
	expect(exact.status()).toBe(409);
	expect(['DEPLOY_CREDENTIALS_REQUIRED', 'SYNC_REQUIRED']).toContain(exactBody.code);
	expect(`${exactBody.code ?? ''} ${exactBody.message ?? ''}`).not.toContain('Coding workspace is disabled');

	// Re-enable with a paused /models response, then disable before it is
	// released. The stale initialization must not continue to /session.
	const followUpRequests: string[] = [];
	const onFollowUpRequest = (req: import('@playwright/test').Request) => {
		const path = new URL(req.url()).pathname;
		if (
			path === `/api/kitchen/${appId}/session` ||
			path.includes(`/api/kitchen/${appId}/session/`)
		) {
			followUpRequests.push(`${req.method()} ${path}`);
		}
	};
	page.on('request', onFollowUpRequest);
	let releaseModels!: () => void;
	let markModelsStarted!: () => void;
	const modelsGate = new Promise<void>((resolve) => (releaseModels = resolve));
	const modelsStarted = new Promise<void>((resolve) => (markModelsStarted = resolve));
	const modelsPattern = `**/api/kitchen/${appId}/models`;
	await page.route(modelsPattern, async (route) => {
		markModelsStarted();
		await modelsGate;
		await route.fulfill({
			json: { models: [], defaultModel: null, canSetKitchenDefault: true, kitchenDefaultOverride: null }
		});
	});
	const saveToggle = async (enabled: boolean) => {
		const responsePromise = page.waitForResponse(
			(response) => response.url().includes('?/setSandboxEnabled') && response.request().method() === 'POST'
		);
		if (enabled) await toggle.check();
		else await toggle.uncheck();
		const response = await responsePromise;
		const body = (await response.json()) as { type?: string; status?: number };
		expect(body.type).toBe('success');
		expect(body.status).toBe(200);
	};
	await saveToggle(true);
	await modelsStarted;
	await saveToggle(false);
	releaseModels();
	await page.waitForTimeout(500);
	expect(followUpRequests).toEqual([]);
	await page.unroute(modelsPattern);

	// Also cover the retry-backoff window: a stale timer must not fire one
	// more /models request after the App has been disabled.
	let modelsAttempts = 0;
	await page.route(modelsPattern, async (route) => {
		modelsAttempts += 1;
		await route.fulfill({ status: 500, body: 'retry later' });
	});
	await saveToggle(true);
	await expect.poll(() => modelsAttempts).toBe(1);
	await page.waitForTimeout(100);
	await saveToggle(false);
	const attemptsAtDisable = modelsAttempts;
	await page.waitForTimeout(2200);
	expect(modelsAttempts).toBe(attemptsAtDisable);
	expect(followUpRequests).toEqual([]);
	await page.unroute(modelsPattern);

	// Now fake a complete session. Hold its first permission poll and let its
	// event stream fail; disabling must cancel both the next poll and SSE retry.
	followUpRequests.length = 0;
	await page.route(modelsPattern, async (route) => {
		await route.fulfill({
			json: { models: [], defaultModel: null, canSetKitchenDefault: true, kitchenDefaultOverride: null }
		});
	});
	const sessionPattern = `**/api/kitchen/${appId}/session`;
	await page.route(sessionPattern, async (route) => {
		await route.fulfill({ json: { sessionId: 'fake-session' } });
	});
	const eventsPattern = `**/api/kitchen/${appId}/session/fake-session/events*`;
	await page.route(eventsPattern, async (route) => {
		await route.fulfill({ status: 500, body: 'fake event failure' });
	});
	let releasePermission!: () => void;
	let markPermissionStarted!: () => void;
	const permissionGate = new Promise<void>((resolve) => (releasePermission = resolve));
	const permissionStarted = new Promise<void>((resolve) => (markPermissionStarted = resolve));
	const permissionPattern = `**/api/kitchen/${appId}/session/fake-session/permission`;
	await page.route(permissionPattern, async (route) => {
		markPermissionStarted();
		await permissionGate;
		await route.fulfill({ json: { permissions: [] } });
	});
	await saveToggle(true);
	await permissionStarted;
	await saveToggle(false);
	const requestsAtDisable = [...followUpRequests];
	releasePermission();
	await page.waitForTimeout(2000);
	expect(followUpRequests).toEqual(requestsAtDisable);
	page.off('request', onFollowUpRequest);
	await page.unroute(modelsPattern);
	await page.unroute(sessionPattern);
	await page.unroute(eventsPattern);
	await page.unroute(permissionPattern);

	// Disabling is not destructive; explicit teardown remains available while
	// off. A pending DELETE serializes against re-enable in the UI.
	let releaseDestroy!: () => void;
	let markDestroyStarted!: () => void;
	const destroyGate = new Promise<void>((resolve) => (releaseDestroy = resolve));
	const destroyStarted = new Promise<void>((resolve) => (markDestroyStarted = resolve));
	const destroyPattern = `**/api/kitchen/${appId}`;
	await page.route(destroyPattern, async (route) => {
		if (route.request().method() !== 'DELETE') return route.continue();
		markDestroyStarted();
		await destroyGate;
		await route.fulfill({ json: { ok: true } });
	});
	page.once('dialog', (dialog) => dialog.accept());
	await page.getByTestId('destroy-sandbox').click();
	await destroyStarted;
	await expect(toggle).toBeDisabled();
	await expect(page.getByTestId('destroy-sandbox')).toBeDisabled();
	releaseDestroy();
	await expect(page.getByTestId('destroy-sandbox')).toHaveText('Sandbox destroyed');
	await expect(toggle).toBeEnabled();
	await page.unroute(destroyPattern);

	// Perform the real local teardown after the intercepted UI check.
	const destroy = await request.delete(`/api/kitchen/${appId}`);
	expect(destroy.ok(), await destroy.text()).toBe(true);
});

test('an ordinary Chef cannot change the Head-Chef-only workspace setting', async ({ browser }) => {
	const cookie = JSON.parse(
		await readFile(new URL('../playwright/.auth/workspace-chef-cookie.json', import.meta.url), 'utf8')
	) as { name: string; value: string };
	const context = await browser.newContext({ baseURL: 'http://localhost:4173' });
	try {
		await context.addCookies([{ ...cookie, url: 'http://localhost:4173' }]);
		const page = await context.newPage();
		await page.goto(`/apps/${WORKSPACE_APP_ID}`);
		await expect(page.getByTestId('workspace-disabled')).toBeVisible();
		await expect(page.getByText('Only the Head Chef can change this setting.')).toBeVisible();
		await expect(page.getByTestId('sandbox-enabled')).toHaveCount(0);
		const update = await context.request.post(`/apps/${WORKSPACE_APP_ID}?/setSandboxEnabled`, {
			form: { enabled: 'true' },
			headers: { 'x-sveltekit-action': 'true' }
		});
		const body = (await update.json()) as { status?: number };
		expect(body.status).toBe(403);
	} finally {
		await context.close();
	}
});
