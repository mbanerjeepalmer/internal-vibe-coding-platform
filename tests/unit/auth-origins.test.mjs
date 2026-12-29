import { test } from 'node:test';
import assert from 'node:assert/strict';
import { trustedAuthOrigins } from '../../src/lib/server/auth-origins.ts';

function database(callbackUrl, fails = false) {
  return {
    prepare() {
      return {
        async first() {
          if (fails) throw new Error('table is not available yet');
          return callbackUrl ? { callbackUrl } : null;
        }
      };
    }
  };
}

test('trusted origins include the request and configured Access callback origins', async () => {
  const origins = await trustedAuthOrigins(
    database('https://team.cloudflareaccess.com/cdn-cgi/access/callback'),
    'https://vibe.kitchen'
  );
  assert.deepEqual(origins, ['https://vibe.kitchen', 'https://team.cloudflareaccess.com']);
});

test('trusted origins fail closed to the request origin before setup or on lookup errors', async () => {
  assert.deepEqual(await trustedAuthOrigins(database(null), 'https://vibe.kitchen'), ['https://vibe.kitchen']);
  assert.deepEqual(await trustedAuthOrigins(database(null, true), 'https://vibe.kitchen'), ['https://vibe.kitchen']);
});
