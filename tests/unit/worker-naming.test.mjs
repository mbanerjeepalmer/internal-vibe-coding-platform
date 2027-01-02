import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appHostnameForWorker, normalizeAppSubdomain, workerNameForApp } from '../../src/lib/server/worker-naming.ts';

test('custom App subdomains become both the Worker script and the public hostname', () => {
  const subdomain = normalizeAppSubdomain('Romanian-Reader');
  assert.equal(subdomain, 'romanian-reader');
  assert.equal(workerNameForApp('app-id', subdomain), 'romanian-reader');
  assert.equal(appHostnameForWorker(workerNameForApp('app-id', subdomain)), 'romanian-reader.vibe.kitchen');
});

test('invalid/reserved custom subdomains are rejected and unset Apps keep their ID hostname', () => {
  for (const value of ['', '-bad', 'bad-', 'two words', 'www', 'a'.repeat(64)]) {
    assert.throws(() => normalizeAppSubdomain(value));
  }
  assert.equal(workerNameForApp('app-123'), 'vibe-app-123');
});
