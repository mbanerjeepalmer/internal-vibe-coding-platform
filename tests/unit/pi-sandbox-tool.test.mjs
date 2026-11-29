import test from 'node:test';
import assert from 'node:assert/strict';
import { createSandboxCommandTool } from '../../src/lib/server/pi/sandbox-tool.js';

test('command tool uses only server-selected workspace and is unsafe to replay', async () => {
  const calls = [];
  const tool = createSandboxCommandTool({ projectId: 'app-a', schema: {}, provider: {
    async executeShellCommand(...args) { calls.push(args); return { exitCode: 0, output: 'ok' }; }
  }});
  assert.equal(tool.replay, 'unsafe');
  const result = await tool.execute({ command: 'ls', projectId: 'app-b' });
  assert.deepEqual(calls, [['app-a', 'ls']]);
  assert.match(result.output[0].text, /ok\nExit code: 0/);
});

test('rejects missing and excessive commands and bounds output', async () => {
  const tool = createSandboxCommandTool({ projectId: 'app-a', schema: {}, provider: {
    async executeShellCommand() { return { exitCode: 3, output: 'x'.repeat(20000) }; }
  }});
  await assert.rejects(tool.execute({ command: '' }));
  await assert.rejects(tool.execute({ command: 'x'.repeat(16001) }));
  const result = await tool.execute({ command: 'x' });
  assert.ok(result.output[0].text.length < 16100);
  assert.match(result.output[0].text, /Earlier output omitted/);
  assert.match(result.output[0].text, /Exit code: 3/);
});
