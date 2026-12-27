import { test, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';

test('the canonical Worker contract is publicly available as Markdown', async ({ request }) => {
	const response = await request.get('/contract.md');
	expect(response.ok()).toBe(true);
	expect(response.headers()['content-type']).toContain('text/markdown');
	expect(response.headers()['x-content-type-options']).toBe('nosniff');

	const [served, canonical] = await Promise.all([
		response.text(),
		readFile(new URL('../docs/worker-contract.md', import.meta.url), 'utf8')
	]);
	expect(served).toBe(canonical);
	expect(served).toContain('# Vibe Kitchen Worker contract');
	expect(served).toContain('Deployment targets an **exact commit SHA**');
});

test('exact-commit deployment enforces session and App authorization', async ({ browser, request }) => {
	const commit = 'a'.repeat(40);
	const anonymous = await browser.newContext({ baseURL: 'http://localhost:4173' });
	await anonymous.clearCookies();
	const signedOut = await anonymous.request.post('/api/kitchen/not-a-real-app/deploy/commit', {
		data: { commit }
	});
	expect(signedOut.status(), await signedOut.text()).toBe(401);
	await anonymous.close();

	const unknownApp = await request.post('/api/kitchen/not-a-real-app/deploy/commit', {
		data: { commit }
	});
	expect(unknownApp.status()).toBe(404);
});
