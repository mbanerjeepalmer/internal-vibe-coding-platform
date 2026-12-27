import { test } from 'node:test';
import assert from 'node:assert/strict';
import { effectiveRuntimeSecrets, saveSecret } from '../../src/lib/server/secrets.ts';

const encoder = new TextEncoder();

async function encryptedRow(name, value, keyMaterial) {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(keyMaterial));
  const key = await crypto.subtle.importKey('raw', digest, { name: 'AES-GCM' }, false, ['encrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, encoder.encode(value));
  const encode = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes)));
  return { name, ciphertext: encode(ciphertext), iv: encode(iv) };
}

function fixture(kitchen, app) {
  const queries = [];
  const db = {
    prepare(sql) {
      queries.push(sql);
      return {
        bind() {
          return {
            first: async () => ({ kitchenId: 'kitchen' }),
            all: async () => {
              if (sql.includes('FROM secrets WHERE kitchen_id = ?')) return { results: kitchen };
              if (sql.includes('FROM secrets WHERE app_id = ?')) return { results: app };
              throw new Error(`Unexpected query: ${sql}`);
            }
          };
        }
      };
    }
  };
  return { db, queries };
}

test('runtime secrets include deploy-only values and App values override Kitchen values', async () => {
  const key = 'test-encryption-key';
  const kitchen = await Promise.all([
    encryptedRow('SHARED_NAME', 'kitchen-value', key),
    encryptedRow('KITCHEN_ONLY', 'kitchen-only', key),
    encryptedRow('DEPLOY_ONLY', 'deploy-only-value', key),
    encryptedRow('CLOUDFLARE_API_TOKEN', 'platform-token', key),
    encryptedRow('CLOUDFLARE_ACCOUNT_ID', 'platform-account', key)
  ]);
  const app = await Promise.all([
    encryptedRow('SHARED_NAME', 'app-value', key),
    encryptedRow('APP_ONLY', 'app-only', key)
  ]);
  const { db, queries } = fixture(kitchen, app);
  const result = await effectiveRuntimeSecrets(db, 'app', key);
  assert.deepEqual(result, {
    SHARED_NAME: 'app-value',
    KITCHEN_ONLY: 'kitchen-only',
    DEPLOY_ONLY: 'deploy-only-value',
    APP_ONLY: 'app-only'
  });
  assert.equal(queries.some((sql) => sql.includes('agent_visible')), false);
});

test('platform deployment credential names are reserved and never enter runtime state', async () => {
  const key = 'test-encryption-key';
  const kitchen = await Promise.all([
    encryptedRow('CLOUDFLARE_API_TOKEN', 'platform-token', key),
    encryptedRow('CLOUDFLARE_ACCOUNT_ID', 'platform-account', key),
    encryptedRow('APP_API_KEY', 'application-value', key)
  ]);
  const { db } = fixture(kitchen, []);
  const result = await effectiveRuntimeSecrets(db, 'app', key);
  assert.deepEqual(result, { APP_API_KEY: 'application-value' });
  await assert.rejects(
    () => saveSecret(db, 'user', 'app', 'app', 'CLOUDFLARE_API_TOKEN', 'value', key),
    /store it only as a Kitchen deploy-only secret/
  );
});

test('runtime secret resolution still requires encryption key material', async () => {
  const { db } = fixture([], []);
  await assert.rejects(() => effectiveRuntimeSecrets(db, 'app', undefined), /SECRET_ENCRYPTION_KEY/);
});
