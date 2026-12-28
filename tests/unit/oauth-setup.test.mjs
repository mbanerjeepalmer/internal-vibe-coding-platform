import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getPlatformOidcConfig, requirePlatformOidcConfig, setupPlatformOidc } from '../../src/lib/server/oauth-setup.ts';
import { DeploymentError } from '../../src/lib/server/deployment-errors.ts';

const configRow = {
  clientId: 'client-1',
  identityProviderId: 'idp-1',
  callbackUrl: 'https://team.cloudflareaccess.com/cdn-cgi/access/callback',
  createdAt: '2026-01-01',
  updatedAt: '2026-01-01'
};

function database(row) {
  return {
    prepare() {
      return {
        bind() { return this; },
        async first() { return row ?? null; },
        async run() { return { meta: { changes: 1 } }; }
      };
    }
  };
}

const request = new Request('https://vibe.kitchen/executive/oidc-setup', { method: 'POST' });

test('OIDC config lookup is idempotent and missing setup fails closed', async () => {
  assert.deepEqual(await getPlatformOidcConfig(database(configRow)), configRow);
  assert.deepEqual(await requirePlatformOidcConfig(database(configRow)), configRow);
  await assert.rejects(
    () => requirePlatformOidcConfig(database(null)),
    (error) => error instanceof DeploymentError && error.code === 'OIDC_NOT_CONFIGURED'
  );

  const result = await setupPlatformOidc({
    db: database(configRow),
    env: {},
    request,
    callbackUrl: 'not a URL',
    fetchImpl: async () => { throw new Error('fetch must not be called'); }
  });
  assert.equal(result.created, false);
  assert.deepEqual(result.config, configRow);
});

test('OIDC setup validates callback and credentials before registering a client', async () => {
  await assert.rejects(
    () => setupPlatformOidc({ db: database(null), env: {}, request, callbackUrl: 'https://example.com/callback' }),
    (error) => error instanceof DeploymentError && error.code === 'INVALID_OIDC_CALLBACK'
  );
  await assert.rejects(
    () => setupPlatformOidc({
      db: database(null),
      env: {},
      request,
      callbackUrl: 'https://team.cloudflareaccess.com/cdn-cgi/access/callback'
    }),
    (error) => error instanceof DeploymentError && error.code === 'DEPLOY_CREDENTIALS_REQUIRED'
  );
});
