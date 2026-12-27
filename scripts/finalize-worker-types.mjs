import { readFile, writeFile } from 'node:fs/promises';

const typesUrl = new URL('../worker-configuration.d.ts', import.meta.url);
const generatedImport = 'import("./.svelte-kit/cloudflare/_worker").WorkerBuildRunner';
const sourceImport = 'import("./src/lib/server/worker-build-runner").WorkerBuildRunner';
const source = await readFile(typesUrl, 'utf8');

if (source.includes(generatedImport)) {
	await writeFile(typesUrl, source.replaceAll(generatedImport, sourceImport));
}
