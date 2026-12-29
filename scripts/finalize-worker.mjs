import { readFile, writeFile } from 'node:fs/promises';

// adapter-cloudflare owns this generated file. Append custom exports only
// after SvelteKit finishes so Vite never has to resolve `cloudflare:workers`;
// Wrangler resolves them during its own production bundle step.
const workerUrl = new URL('../.svelte-kit/cloudflare/_worker.js', import.meta.url);
const exportStatement = "export { WorkerBuildRunner } from '../../src/lib/server/worker-build-runner.ts';";
const tokenExchangeHandler = `// OIDC token exchange is server-to-server and may omit Origin. Route this
// single endpoint directly to Better Auth so SvelteKit's browser-form CSRF
// check does not reject it. Better Auth still validates every supplied origin.
const vibeOriginalFetch = worker_default.fetch.bind(worker_default);
worker_default.fetch = async (request, env, ctx) => {
	if (request.method === 'POST' && new URL(request.url).pathname === '/api/auth/oauth2/token') {
		const { createAuth } = await import('../../src/lib/server/auth.ts');
		return createAuth(env, new URL(request.url).origin).handler(request);
	}
	return vibeOriginalFetch(request, env, ctx);
};`;
const source = await readFile(workerUrl, 'utf8');
let output = source;

if (!output.includes('const vibeOriginalFetch')) {
	output = `${output.trimEnd()}\n\n// Added by scripts/finalize-worker.mjs\n${tokenExchangeHandler}\n`;
}
if (!output.includes(exportStatement)) {
	if (output.includes('WorkerBuildRunner')) {
		throw new Error('Generated Worker contains an unexpected WorkerBuildRunner reference.');
	}
	output = `${output.trimEnd()}\n\n// Added by scripts/finalize-worker.mjs\n${exportStatement}\n`;
}
if (output !== source) await writeFile(workerUrl, output);
