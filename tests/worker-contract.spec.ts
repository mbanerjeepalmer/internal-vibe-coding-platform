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
