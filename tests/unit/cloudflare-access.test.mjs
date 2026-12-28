import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAccessApplication, setAccessPolicy } from '../../src/lib/server/cloudflare-access.ts';

const creds = { CLOUDFLARE_API_TOKEN: 'test-token', CLOUDFLARE_ACCOUNT_ID: 'test-account' };
const hostname = 'vibe-app-1.vibe.kitchen';

function jsonResponse(result, status = 200) {
  return new Response(JSON.stringify({ success: status < 400, result, errors: [] }), {
    status,
    headers: { 'content-type': 'application/json' }
  });
}

test('Access Applications are created for the exact hostname with auth and a health override already configured', async () => {
  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    calls.push({ url: String(input), init });
    return jsonResponse({ id: 'access-1' });
  };
  try {
    const id = await createAccessApplication(creds, { name: 'Vibe app: Demo', hostname, rules: [], identityProviderId: 'idp-better-auth' });
    assert.equal(id, 'access-1');
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.equal(calls.length, 1);
  assert.equal(calls[0].init.method, 'POST');
  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.domain, hostname);
  assert.deepEqual(body.allowed_idps, ['idp-better-auth']);
  assert.deepEqual(body.destinations, [{
    type: 'public',
    uri: hostname,
    overrides: [{ behavior: 'public', path_pattern: '/health' }]
  }]);
  assert.equal(body.policies[0].decision, 'deny');
  assert.deepEqual(body.policies[0].include, [{ everyone: {} }]);
  assert.equal(JSON.stringify(body).includes('Public access'), false);
});

test('policy updates preserve Worker destinations and converge hostname auth without duplicates', async () => {
  const current = {
    id: 'access-1',
    domain: hostname,
    session_duration: '24h',
    destinations: [
      { type: 'worker', worker_id: 'worker-1' },
      { type: 'public', uri: hostname, overrides: [] },
      { type: 'public', uri: 'other.example.com' }
    ],
    policies: [{ name: 'Old public policy', decision: 'allow', include: [{ everyone: {} }] }]
  };
  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    calls.push({ url: String(input), init });
    return jsonResponse((init.method ?? 'GET') === 'GET' ? current : {});
  };
  try {
    await setAccessPolicy(creds, 'access-1', [
      { ruleType: 'email', value: 'chef@example.com' },
      { ruleType: 'domain', value: 'example.com' }
    ], { hostname, identityProviderId: 'idp-better-auth' });
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.equal(calls.length, 2);
  assert.equal(calls[1].init.method, 'PUT');
  const body = JSON.parse(calls[1].init.body);
  assert.equal(body.session_duration, '24h');
  assert.equal(body.domain, hostname);
  assert.deepEqual(body.allowed_idps, ['idp-better-auth']);
  assert.equal(body.destinations.length, 3);
  assert.deepEqual(body.destinations[0], { type: 'worker', worker_id: 'worker-1' });
  assert.deepEqual(body.destinations[1], { type: 'public', uri: 'other.example.com' });
  assert.deepEqual(body.destinations[2], {
    type: 'public',
    uri: hostname,
    overrides: [{ behavior: 'public', path_pattern: '/health' }]
  });
  assert.equal(body.policies[0].decision, 'allow');
  assert.deepEqual(body.policies[0].include, [
    { email: { email: 'chef@example.com' } },
    { email_domain: { domain: 'example.com' } }
  ]);
});
