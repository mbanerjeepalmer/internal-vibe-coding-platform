import { test, expect } from '@playwright/test';

// Exercises the authenticated metadata route and unconfigured UI without
// requiring GitHub credentials. Sync state transitions use mocked unit tests.
test.describe.configure({ mode: 'serial' });

const runId = Date.now().toString(36);

test('Git status is authorised and unconfigured instances fail clearly', async ({ page, request }) => {
	const kitchenName = `Git Kitchen ${runId}`;
	const appName = `Git App ${runId}`;
	await page.goto('/home');
	await expect(async () => {
		await page.getByRole('button', { name: '+ New Kitchen' }).click();
		await expect(page.getByPlaceholder('Kitchen name')).toBeVisible({ timeout: 1000 });
	}).toPass({ timeout: 10000 });
	await page.getByPlaceholder('Kitchen name').fill(kitchenName);
	await page.getByRole('button', { name: 'Create' }).click();
	await page.getByRole('link', { name: kitchenName }).click();
	await expect(async () => {
		await page.getByRole('button', { name: '+ New app' }).click();
		await expect(page.getByPlaceholder('App name')).toBeVisible({ timeout: 1000 });
	}).toPass({ timeout: 10000 });
	await page.getByPlaceholder('App name').fill(appName);
	await page.getByRole('button', { name: 'Create' }).click();
	await expect(page).toHaveURL(/\/apps\//);
	const appId = new URL(page.url()).pathname.split('/apps/')[1];

	const response = await request.get(`/api/kitchen/${appId}/git`);
	expect(response.ok()).toBe(true);
	const status = await response.json();
	expect(status.repository).toBeNull();
	expect(status.connection).toBeNull();
	expect(status.accountLinked).toBe(false);
	expect(typeof status.configured).toBe('boolean');
	if (!status.configured) {
		await page.getByTestId('git-panel-toggle').click();
		await expect(page.getByTestId('git-panel')).toContainText('GitHub OAuth is not configured');
	}

	// Unlinking metadata is local and safe even when OAuth is not configured.
	const unlink = await request.post(`/api/kitchen/${appId}/git`, { data: { action: 'unlink' } });
	expect(unlink.ok()).toBe(true);
	expect(await unlink.json()).toEqual({ success: true, repository: null });

	if (status.configured) {
		test.skip(true, 'This developer instance has GitHub configured; do not call the real API from the fixture suite.');
	}
	const unavailable = await request.post(`/api/kitchen/${appId}/git`, { data: { action: 'repositories' } });
	expect(unavailable.status()).toBe(503);
	expect((await unavailable.json()).error).toContain('GitHub OAuth is not configured');
});
