import test from 'node:test';
import assert from 'node:assert/strict';
import { submitPiTurn } from '../../src/lib/server/pi/turn.js';
const app = 'b7669275-b8df-40f5-9515-93c2f62c850a';
test('routes to the server-selected app and preserves the idempotency key', async () => {
  const calls = [];
  const namespace = { getByName(name) { calls.push(name); return { submit: async (...args) => { calls.push(args); return { status: 'done' }; } }; } };
  const result = await submitPiTurn({ namespace, appId: app, prompt: 'hello', operationId: 'request_1', session: 'other-app' });
  assert.deepEqual(calls, [app, ['hello', 'request_1', app]]);
  assert.equal(result.status, 'done');
});
test('fails closed when backend or inputs are invalid', async () => {
  await assert.rejects(submitPiTurn({ appId: app, prompt: 'x', operationId: 'a' }), /not configured/);
  const namespace = { getByName() { throw new Error('must not route'); } };
  await assert.rejects(submitPiTurn({ namespace, appId: 'bad', prompt: 'x', operationId: 'a' }), /Invalid app/);
  await assert.rejects(submitPiTurn({ namespace, appId: app, prompt: ' ', operationId: 'a' }), /Prompt/);
  await assert.rejects(submitPiTurn({ namespace, appId: app, prompt: 'x', operationId: '../a' }), /Invalid operation/);
});
