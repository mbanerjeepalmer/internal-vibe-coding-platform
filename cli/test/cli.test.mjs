import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const CLI = fileURLToPath(new URL('../vk.mjs', import.meta.url));
const APP_ID = 'app-1';
const TOKEN = `vk_machine_${'A'.repeat(43)}`;
const COMMIT = 'a'.repeat(40);

async function apiFixture(t) {
	const requests = [];
	const server = createServer(async (request, response) => {
		let body = '';
		for await (const chunk of request) body += chunk;
		requests.push({
			method: request.method,
			url: request.url,
			authorization: request.headers.authorization,
			idempotencyKey: request.headers['idempotency-key'],
			body: body ? JSON.parse(body) : null
		});
		response.setHeader('content-type', 'application/json');
		if (request.method === 'POST' && request.url === `/api/machine/v1/apps/${APP_ID}/deployments`) {
			response.end(JSON.stringify({ id: 'dep-1', status: 'succeeded', commit: COMMIT, success: true }));
		} else if (request.method === 'GET' && request.url === `/api/machine/v1/apps/${APP_ID}/deployments?limit=20`) {
			response.end(JSON.stringify({ deployments: [{ id: 'dep-1', status: 'succeeded' }] }));
		} else if (request.method === 'GET' && request.url === `/api/machine/v1/apps/${APP_ID}/deployments/dep-1`) {
			response.end(JSON.stringify({ id: 'dep-1', status: 'succeeded' }));
		} else if (request.method === 'POST' && request.url === `/api/machine/v1/apps/${APP_ID}/deployments/dep-1/rollback`) {
			response.end(JSON.stringify({ id: 'dep-2', rollbackOf: 'dep-1', status: 'succeeded' }));
		} else if (request.method === 'POST' && request.url === `/api/machine/v1/apps/${APP_ID}/deployments/dep-1/recover`) {
			response.end(JSON.stringify({ id: 'dep-1', status: 'unknown' }));
		} else {
			response.statusCode = 404;
			response.end(JSON.stringify({ error: { code: 'NOT_FOUND', message: 'Deployment not found.' } }));
		}
	});
	await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
	t.after(() => new Promise((resolve) => server.close(resolve)));
	const address = server.address();
	return { requests, baseUrl: `http://127.0.0.1:${address.port}` };
}

async function runCli(args, { input = '', baseUrl, configDir }) {
	const child = spawn(process.execPath, [CLI, ...args], {
		env: {
			...process.env,
			VK_CREDENTIAL_STORE: 'file',
			VK_CONFIG_DIR: configDir,
			VK_BASE_URL: baseUrl
		},
		stdio: ['pipe', 'pipe', 'pipe']
	});
	let stdout = '';
	let stderr = '';
	child.stdout.setEncoding('utf8');
	child.stderr.setEncoding('utf8');
	child.stdout.on('data', (chunk) => { stdout += chunk; });
	child.stderr.on('data', (chunk) => { stderr += chunk; });
	child.stdin.end(input);
	const code = await new Promise((resolve, reject) => {
		child.once('error', reject);
		child.once('close', resolve);
	});
	return { code, stdout, stderr };
}

test('CLI stores credentials securely and uses the machine deployment interface', { timeout: 20_000 }, async (t) => {
	const configDir = await mkdtemp(join(tmpdir(), 'vk-cli-test-'));
	t.after(() => rm(configDir, { recursive: true, force: true }));
	const { requests, baseUrl } = await apiFixture(t);

	const auth = await runCli(['auth', 'set', '--app', APP_ID], { input: `${TOKEN}\n`, baseUrl, configDir });
	assert.equal(auth.code, 0, auth.stderr);
	assert.equal(auth.stdout.includes(TOKEN), false);
	assert.equal(auth.stderr.includes(TOKEN), false);
	const credentialPath = join(configDir, 'credentials', `${APP_ID}.token`);
	assert.equal((await stat(credentialPath)).mode & 0o777, 0o600);
	assert.equal((await readFile(credentialPath, 'utf8')).trim(), TOKEN);

	const deployed = await runCli([
		'deploy', '--app', APP_ID, '--commit', COMMIT, '--idempotency-key', 'deploy-key'
	], { baseUrl, configDir });
	assert.equal(deployed.code, 0, deployed.stderr);
	assert.equal(JSON.parse(deployed.stdout).id, 'dep-1');
	assert.equal(deployed.stdout.includes(TOKEN), false);
	assert.equal(deployed.stderr.includes(TOKEN), false);

	const listed = await runCli(['deployments', '--app', APP_ID], { baseUrl, configDir });
	assert.equal(listed.code, 0, listed.stderr);
	assert.equal(JSON.parse(listed.stdout).deployments[0].id, 'dep-1');

	const status = await runCli(['status', '--app', APP_ID, '--deployment', 'dep-1'], { baseUrl, configDir });
	assert.equal(status.code, 0, status.stderr);
	assert.equal(JSON.parse(status.stdout).status, 'succeeded');

	const rollback = await runCli([
		'rollback', '--app', APP_ID, '--deployment', 'dep-1', '--idempotency-key', 'rollback-key'
	], { baseUrl, configDir });
	assert.equal(rollback.code, 0, rollback.stderr);
	assert.equal(JSON.parse(rollback.stdout).rollbackOf, 'dep-1');

	const recovered = await runCli([
		'recover', '--app', APP_ID, '--deployment', 'dep-1', '--confirm', 'inspect-worker'
	], { baseUrl, configDir });
	assert.equal(recovered.code, 0, recovered.stderr);
	assert.equal(JSON.parse(recovered.stdout).status, 'unknown');

	assert.deepEqual(requests.map((request) => [request.method, request.url]), [
		['POST', `/api/machine/v1/apps/${APP_ID}/deployments`],
		['GET', `/api/machine/v1/apps/${APP_ID}/deployments?limit=20`],
		['GET', `/api/machine/v1/apps/${APP_ID}/deployments/dep-1`],
		['POST', `/api/machine/v1/apps/${APP_ID}/deployments/dep-1/rollback`],
		['POST', `/api/machine/v1/apps/${APP_ID}/deployments/dep-1/recover`]
	]);
	for (const request of requests) assert.equal(request.authorization, `Bearer ${TOKEN}`);
	assert.equal(requests[0].idempotencyKey, 'deploy-key');
	assert.deepEqual(requests[0].body, { commit: COMMIT });
	assert.equal(requests[3].idempotencyKey, 'rollback-key');
	assert.deepEqual(requests[4].body, { confirm: 'inspect-worker' });

	const cleared = await runCli(['auth', 'clear', '--app', APP_ID], { baseUrl, configDir });
	assert.equal(cleared.code, 0, cleared.stderr);
	await assert.rejects(() => stat(credentialPath));
});

test('CLI returns API errors without exposing the credential', { timeout: 10_000 }, async (t) => {
	const configDir = await mkdtemp(join(tmpdir(), 'vk-cli-error-'));
	t.after(() => rm(configDir, { recursive: true, force: true }));
	const { baseUrl } = await apiFixture(t);
	await runCli(['auth', 'set', '--app', APP_ID], { input: TOKEN, baseUrl, configDir });
	const result = await runCli(['status', '--app', APP_ID, '--deployment', 'missing'], { baseUrl, configDir });
	assert.equal(result.code, 1);
	assert.equal(JSON.parse(result.stdout).error.code, 'NOT_FOUND');
	assert.equal(result.stdout.includes(TOKEN), false);
	assert.equal(result.stderr.includes(TOKEN), false);
});

test('CLI rejects unknown options, missing option values, and remote plain HTTP', { timeout: 10_000 }, async (t) => {
	const configDir = await mkdtemp(join(tmpdir(), 'vk-cli-options-'));
	t.after(() => rm(configDir, { recursive: true, force: true }));
	const { requests, baseUrl } = await apiFixture(t);
	await runCli(['auth', 'set', '--app', APP_ID], { input: TOKEN, baseUrl, configDir });

	const typo = await runCli([
		'deploy', '--app', APP_ID, '--commit', COMMIT, '--idempotency-keyy', 'typo'
	], { baseUrl, configDir });
	assert.equal(typo.code, 1);
	assert.match(typo.stderr, /Unknown option/);

	const valueless = await runCli([
		'deploy', '--app', APP_ID, '--commit', COMMIT, '--idempotency-key'
	], { baseUrl, configDir });
	assert.equal(valueless.code, 1);
	assert.match(valueless.stderr, /requires a nonempty value/);
	assert.equal(requests.length, 0);

	const insecure = await runCli([
		'status', '--app', APP_ID, '--deployment', 'dep-1', '--base-url', 'http://example.com'
	], { baseUrl, configDir });
	assert.equal(insecure.code, 1);
	assert.match(insecure.stderr, /must use HTTPS/);
	assert.equal(requests.length, 0);
});

test('CLI rejects tokens supplied as arguments', async (t) => {
	const configDir = await mkdtemp(join(tmpdir(), 'vk-cli-argv-'));
	t.after(() => rm(configDir, { recursive: true, force: true }));
	const result = await runCli(['deploy', '--app', APP_ID, '--commit', COMMIT, '--token', TOKEN], {
		baseUrl: 'http://127.0.0.1:1',
		configDir
	});
	assert.equal(result.code, 1);
	assert.match(result.stderr, /Credential material is not allowed in command arguments/);
	assert.equal(result.stderr.includes(TOKEN), false);
});
