import { readFile, writeFile } from 'node:fs/promises';

// adapter-cloudflare owns this generated file. Append the Durable Object only
// after SvelteKit finishes so Vite never has to resolve `cloudflare:workers`;
// Wrangler resolves it during its own production bundle step.
const workerUrl = new URL('../.svelte-kit/cloudflare/_worker.js', import.meta.url);
const exportStatement = "export { WorkerBuildRunner } from '../../src/lib/server/worker-build-runner.ts';";
const source = await readFile(workerUrl, 'utf8');

if (!source.includes(exportStatement)) {
	if (source.includes('WorkerBuildRunner')) {
		throw new Error('Generated Worker contains an unexpected WorkerBuildRunner reference.');
	}
	await writeFile(workerUrl, `${source.trimEnd()}\n\n// Added by scripts/finalize-worker.mjs\n${exportStatement}\n`);
}
