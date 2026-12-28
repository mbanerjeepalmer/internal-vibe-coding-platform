import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  prepareWorkerDeployment,
  runWorkerDeployment,
  WorkerContractError
} from '../../src/lib/server/worker-deployment.ts';
import { parseGzipTarArchive } from '../../src/lib/server/git/archive.ts';

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const bytes = (value) => typeof value === 'string' ? encoder.encode(value) : value;

function stream(value) {
  return new ReadableStream({
    start(controller) {
      if (value) controller.enqueue(bytes(value));
      controller.close();
    }
  });
}

function fixture({ failCommand, secretList = [], cleanupFails = false } = {}) {
  const calls = [];
  const container = {
    running: false,
    start(options) {
      calls.push({ kind: 'start', options });
      this.running = true;
    },
    async exec(command, options = {}) {
      const call = { kind: 'exec', command, options, stdin: null };
      calls.push(call);
      if (options.stdin) call.stdin = await new Response(options.stdin).arrayBuffer();
      const joined = command.join(' ');
      const failed = failCommand && joined.includes(failCommand);
      let stdout = '';
      let stderr = '';
      if (joined.includes('wrangler deploy')) {
        stdout = 'Deployed to https://vibe-app.example.workers.dev\n';
      } else if (joined.includes('secret list')) {
        stdout = JSON.stringify(secretList);
      }
      if (failed) stderr = `failure for ${joined}`;
      return {
        stdout: stream(stdout),
        stderr: stream(stderr),
        exitCode: Promise.resolve(failed ? 1 : 0),
        kill() {}
      };
    },
    async destroy(reason) {
      calls.push({ kind: 'destroy', reason });
      if (cleanupFails) throw new Error('cleanup failed');
      this.running = false;
    }
  };
  return { container, calls };
}

function input(overrides = {}) {
  return {
    archive: new Uint8Array([1, 2, 3]),
    deploymentConfig: '{"name":"vibe-app"}',
    hasPackage: true,
    hasMigrations: true,
    credentials: {
      CLOUDFLARE_API_TOKEN: 'platform-token',
      CLOUDFLARE_ACCOUNT_ID: 'platform-account'
    },
    secrets: { KEEP_SECRET: 'new-secret-value', NEW_SECRET: 'another-secret' },
    commandTimeoutMs: 1000,
    ...overrides
  };
}

function execCalls(calls) {
  return calls.filter((call) => call.kind === 'exec');
}

test('prepareWorkerDeployment validates and packages the exact source tree', async () => {
  const files = [
    {
      path: 'wrangler.jsonc',
      mode: '100644',
      data: bytes(JSON.stringify({
        name: 'local-only',
        main: 'index.js',
        compatibility_date: '2026-12-27',
        d1_databases: [{ binding: 'DB', migrations_dir: 'migrations' }]
      }))
    },
    { path: 'index.js', mode: '100644', data: bytes('export default { fetch() { return new Response("ok"); } };') },
    { path: 'migrations/0001_init.sql', mode: '100644', data: bytes('SELECT 1;') }
  ];
  const prepared = await prepareWorkerDeployment(files);
  assert.equal(prepared.hasPackage, false);
  assert.deepEqual((await parseGzipTarArchive(prepared.archive)).map((file) => file.path), files.map((file) => file.path));

  const invalid = structuredClone(files);
  invalid[0].data = bytes(JSON.stringify({
    main: 'index.js',
    compatibility_date: '2026-12-27',
    build: { command: 'echo unsafe' }
  }));
  await assert.rejects(
    () => prepareWorkerDeployment(invalid),
    (error) => error instanceof WorkerContractError && error.issues.some((issue) => issue.code === 'CUSTOM_BUILD_NOT_SUPPORTED')
  );
});

test('fixed deployment steps preserve credential boundaries and reconcile secrets', async () => {
  const { container, calls } = fixture({
    secretList: [{ name: 'KEEP_SECRET' }, { name: 'OLD_SECRET' }]
  });
  const result = await runWorkerDeployment(container, input());
  assert.equal(result.success, true, result.log);
  assert.equal(result.deployed, true);
  assert.equal(result.url, 'https://vibe-app.vibe.kitchen');
  assert.doesNotMatch(result.url, /workers\.dev/);
  assert.match(result.log, /vibe-app\.example\.workers\.dev/);
  assert.equal(container.running, false);

  const commands = execCalls(calls);
  assert.deepEqual(commands[0].command.slice(0, 3), ['npm', 'install', '--global']);
  assert.ok(commands[0].command.includes('wrangler@4.177.0'));
  assert.deepEqual(commands[1].command, ['mkdir', '-p', '/workspace']);
  assert.deepEqual(commands[2].command, ['tar', '-xzf', '-', '-C', '/workspace']);
  assert.deepEqual(commands[3].command, ['tee', '/workspace/.wrangler.vibe.jsonc']);
  assert.ok(commands[4].command.includes('ci'));
  assert.ok(commands[4].command.includes('--ignore-scripts'));
  assert.ok(commands[5].command.includes('migrations'));
  assert.ok(commands[6].command.includes('deploy'));
  assert.ok(commands[7].command.includes('list'));
  assert.ok(commands[8].command.includes('bulk'));

  assert.equal(decoder.decode(commands[2].stdin), decoder.decode(new Uint8Array([1, 2, 3])));
  assert.equal(decoder.decode(commands[3].stdin), '{"name":"vibe-app"}');
  const bulk = JSON.parse(decoder.decode(commands[8].stdin));
  assert.deepEqual(bulk, {
    KEEP_SECRET: 'new-secret-value',
    NEW_SECRET: 'another-secret',
    OLD_SECRET: null
  });

  for (const call of [commands[0], commands[4]]) {
    assert.equal(call.options.env.CLOUDFLARE_API_TOKEN, undefined);
    assert.equal(call.options.env.CLOUDFLARE_ACCOUNT_ID, undefined);
    assert.equal(call.options.env.KEEP_SECRET, undefined);
  }
  for (const call of [commands[5], commands[6], commands[7], commands[8]]) {
    assert.equal(call.options.env.CLOUDFLARE_API_TOKEN, 'platform-token');
    assert.equal(call.options.env.KEEP_SECRET, undefined);
    assert.equal(call.options.env.NEW_SECRET, undefined);
  }
  assert.equal(calls.at(-1).kind, 'destroy');
});

test('an invalid platform Worker name fails before provisioning', async () => {
  const { container, calls } = fixture();
  const result = await runWorkerDeployment(container, input({ deploymentConfig: '{"name":"app.example.com"}' }));
  assert.equal(result.success, false);
  assert.equal(result.deployed, false);
  assert.equal(result.url, undefined);
  assert.match(result.log, /Invalid platform Worker name/);
  assert.equal(calls.length, 0);
});

test('repositories without SQL migrations skip only the migration step', async () => {
  const { container, calls } = fixture();
  const result = await runWorkerDeployment(container, input({ hasMigrations: false }));
  assert.equal(result.success, true, result.log);
  const commands = execCalls(calls);
  assert.equal(commands.some((call) => call.command.includes('migrations')), false);
  assert.equal(commands.some((call) => call.command.includes('deploy')), true);
  assert.equal(calls.at(-1).kind, 'destroy');
});

test('migration failure stops before deploy and always cleans up', async () => {
  const { container, calls } = fixture({ failCommand: 'migrations' });
  const result = await runWorkerDeployment(container, input({ hasPackage: false }));
  assert.equal(result.success, false);
  assert.equal(result.deployed, false);
  assert.equal(execCalls(calls).some((call) => call.command.includes('deploy')), false);
  assert.equal(calls.at(-1).kind, 'destroy');
});

test('a post-deploy failure is reported as partial and never hidden', async () => {
  const { container, calls } = fixture({ failCommand: 'secret list' });
  const result = await runWorkerDeployment(container, input({ hasPackage: false }));
  assert.equal(result.success, false);
  assert.equal(result.deployed, true);
  assert.equal(result.url, 'https://vibe-app.vibe.kitchen');
  assert.equal(calls.at(-1).kind, 'destroy');
});

test('cleanup failure cannot turn a partial deployment into a success', async () => {
  const { container } = fixture({ cleanupFails: true });
  const result = await runWorkerDeployment(container, input({ hasPackage: false }));
  assert.equal(result.success, false);
  assert.equal(result.deployed, true);
  assert.match(result.log, /cleanup failed/);
});

test('logs are capped and credentials and runtime values are redacted', async () => {
  const { container, calls } = fixture({ failCommand: 'migrations' });
  const originalExec = container.exec;
  container.exec = async (command, options) => {
    const process = await originalExec(command, options);
    if (command.includes('migrations')) {
      return {
        ...process,
        stderr: stream('platform-token platform-account new-secret-value another-secret')
      };
    }
    return process;
  };
  const result = await runWorkerDeployment(container, input());
  assert.equal(result.success, false);
  assert.doesNotMatch(result.log, /platform-token|platform-account|new-secret-value|another-secret/);
  assert.match(result.log, /\[redacted]/);
  assert.ok(result.log.length <= 128 * 1024 + 1024);
  assert.equal(calls.at(-1).kind, 'destroy');
});
