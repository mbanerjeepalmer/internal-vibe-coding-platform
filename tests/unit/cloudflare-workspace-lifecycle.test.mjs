import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import ts from 'typescript';

const source = (await readFile(new URL('../../prototypes/cloudflare-sandbox/workspace.ts', import.meta.url), 'utf8'))
  .replace("import { DurableObject } from 'cloudflare:workers';", 'class DurableObject { constructor(ctx) { this.ctx = ctx; } }');
const js = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText;
const { WorkspaceSandbox } = await import(`data:text/javascript;base64,${Buffer.from(js).toString('base64')}`);

test('failed first provisioning destroys only its new container, allowing retry', async () => {
  let fail = true; let destroys = 0;
  const values = new Map();
  const container = {
    running: false, images: { agent: 'test' },
    start() { this.running = true; },
    async destroy() { this.running = false; destroys++; },
    async exec() { return { async output() { return { exitCode: fail ? 1 : 0, stdout: new Uint8Array(), stderr: new Uint8Array() }; } }; }
  };
  const storage = { async get(k) { return values.get(k); }, async put(k,v) { values.set(k,v); }, async delete(k) { values.delete(k); } };
  const workspace = new WorkspaceSandbox({ container, storage });
  await assert.rejects(workspace.provision(null), /Could not create/);
  assert.equal(destroys, 1);
  assert.equal(await workspace.needsProvisioning(), true);
  fail = false;
  await workspace.provision(null);
  assert.equal(await workspace.needsProvisioning(), false);
});

test('uninitialized running containers are not modified or destroyed', async () => {
  const container = { running: true, images: { agent: 'test' }, async destroy() { throw new Error('must not destroy'); } };
  const workspace = new WorkspaceSandbox({ container, storage: { async get() { return undefined; } } });
  await assert.rejects(workspace.provision(null), /already|running/);
  await assert.rejects(workspace.execute('pwd'), /not running/);
});
