import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFile } from 'node:fs/promises';
import { oauthProviderPlugins } from '../../src/lib/server/oauth-provider.ts';

function databaseWithAdmin(userId) {
  return {
    prepare(sql) {
      return {
        bind(value) {
          return {
            async first() {
              return value === userId ? { allowed: 1 } : null;
            }
          };
        }
      };
    }
  };
}

test('OAuth provider uses RS256 and restricts client and resource administration to Executive Chefs', async () => {
  const [jwt, provider] = oauthProviderPlugins(databaseWithAdmin('admin-1'));
  assert.equal(jwt.options.disableSettingJwtHeader, true);
  assert.equal(jwt.options.jwks.keyPairConfig.alg, 'RS256');
  assert.equal(provider.options.loginPage, '/signin');
  assert.equal(provider.options.consentPage, '/consent');
  assert.equal(provider.options.requireOpenId, true);
  assert.deepEqual(provider.options.scopes, ['openid', 'profile', 'email']);
  assert.deepEqual(
    await provider.options.customIdTokenClaims({
      user: { id: 'user-1', name: 'Test User', email: 'user@example.com', emailVerified: true },
      scopes: ['openid', 'profile', 'email']
    }),
    { name: 'Test User', email: 'user@example.com', email_verified: true }
  );
  assert.deepEqual(
    await provider.options.customIdTokenClaims({
      user: { id: 'user-1', name: 'Test User', email: 'user@example.com', emailVerified: true },
      scopes: ['openid']
    }),
    {}
  );

  assert.equal(await provider.options.clientPrivileges({ user: { id: 'admin-1' } }), true);
  assert.equal(await provider.options.clientPrivileges({ user: { id: 'user-1' } }), false);
  assert.equal(await provider.options.clientPrivileges({ user: undefined }), false);
  assert.equal(await provider.options.resourcePrivileges({ user: { id: 'admin-1' } }), true);
  assert.equal(await provider.options.resourcePrivileges({ user: { id: 'user-1' } }), false);

  const noDatabaseProvider = oauthProviderPlugins()[1];
  assert.equal(await noDatabaseProvider.options.clientPrivileges({ user: { id: 'admin-1' } }), false);
});

test('OAuth migration creates the generated provider and JWKS tables', async () => {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('CREATE TABLE "user" ("id" text primary key); CREATE TABLE "session" ("id" text primary key);');
  const migration = await readFile(new URL('../../migrations/0016_better_auth_oauth_provider.sql', import.meta.url), 'utf8');
  sqlite.exec(migration);
  const tables = sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND (name = 'jwks' OR name LIKE 'oauth%') ORDER BY name").all().map((row) => row.name);
  assert.deepEqual(tables, [
    'jwks',
    'oauthAccessToken',
    'oauthClient',
    'oauthClientAssertion',
    'oauthClientResource',
    'oauthConsent',
    'oauthRefreshToken',
    'oauthResource'
  ]);
});
