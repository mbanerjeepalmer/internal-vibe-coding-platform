import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CloudflareWorkspaceProvider } from '../../src/lib/server/opencode/cloudflare-provider.ts';
import { serializeGzipTarArchive } from '../../src/lib/server/git/archive.ts';

const id = '13d9fc52-4049-437e-87f2-82c125c950ad';
function fixture() {
  const calls = [];
  let fresh = true;
  const bridge = {
    isRunning: async () => false,
    needsProvisioning: async () => fresh,
    provision: async (snapshot) => { calls.push(['provision', snapshot]); fresh = false; },
    start: async (options) => { calls.push(['start', options]); },
    proxy: async (port, request) => { calls.push(['proxy', port, request.url]); return new Response('ok'); },
    destroy: async () => { calls.push(['destroy']); },
    execute: async (command) => ({ exitCode: 0, output: command }),
    listFiles: async (path) => { calls.push(['list', path]); return []; },
    writeFile: async (path, bytes) => { calls.push(['write', path, bytes]); },
    exportSource: async () => new Uint8Array([1])
  };
  return { calls, bridge, provider: new CloudflareWorkspaceProvider({ getByName: () => bridge }) };
}

test('restores fresh project before startup and routes OpenCode through its binding', async () => {
  const { provider, calls } = fixture();
  const snapshot = new Uint8Array([4]);
  const sandbox = await provider.getOrCreateSandbox(id, { restoreSnapshot: async () => snapshot });
  const res = sandbox.fetch ? await sandbox.fetch(new Request('http://sandbox.internal/api/health')) : await fetch(new Request(`${sandbox.baseUrl}/api/health`));
  assert.equal(res.status, 200);
  assert.equal(calls[0][0], 'provision');
  assert.deepEqual(calls[0][1], snapshot);
  assert.equal(calls[1][0], 'start');
  assert.deepEqual(calls[2].slice(0, 2), ['proxy', 4096]);
  await provider.getOrCreateSandbox(id, { restoreSnapshot: async () => { throw new Error('must not reload'); } });
});

test('a failed snapshot read prevents provisioning and starting', async () => {
  const { provider, calls } = fixture();
  await assert.rejects(provider.getOrCreateSandbox(id, { restoreSnapshot: async () => { throw new Error('R2 unavailable'); } }), /R2 unavailable/);
  assert.deepEqual(calls, []);
});

test('rejects escaping file paths before provisioning', async () => {
  const { provider, calls } = fixture();
  for (const path of ['../secrets', '/absolute', 'C:\\Windows', 'a/../../secret', '']) {
    await assert.rejects(provider.writeFile(id, path, new Uint8Array()), /Invalid path/);
  }
  assert.deepEqual(calls, []);
});

test('validates and delegates workspace replacement without provisioning on failure', async () => {
  const { provider, calls, bridge } = fixture();
  const archive = await serializeGzipTarArchive([{ path: 'index.js', mode: '100644', data: new Uint8Array([1]) }]);
  await assert.rejects(provider.replaceSourceFromArchive(id, archive), /does not support/);
  assert.deepEqual(calls, []);
  await assert.rejects(provider.replaceSourceFromArchive(id, new Uint8Array([1, 2, 3])), /does not support/);
  assert.deepEqual(calls, []);

  bridge.replaceSourceFromArchive = async (bytes) => { calls.push(['replace', bytes]); };
  await provider.replaceSourceFromArchive(id, archive, { sourceMode: 'git' });
  assert.equal(calls.at(-1)[0], 'replace');
  assert.deepEqual(calls.at(-1)[1], archive);
  await assert.rejects(provider.replaceSourceFromArchive(id, new Uint8Array([1, 2, 3])), /Invalid|gzip|archive/);
});

test('never passes credentials to deploy or undeploy', async () => {
  const { provider, calls } = fixture();
  assert.equal((await provider.deployProject(id, { CLOUDFLARE_API_TOKEN: 'test-only', CLOUDFLARE_ACCOUNT_ID: 'acct' } , { databaseId: 'db', databaseName: 'db' })).success, false);
  assert.equal((await provider.undeployProject(id, { CLOUDFLARE_API_TOKEN: 'test-only', CLOUDFLARE_ACCOUNT_ID: 'acct' } )).success, false);
  assert.deepEqual(calls, []);
});
