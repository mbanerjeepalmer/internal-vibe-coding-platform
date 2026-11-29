import test from 'node:test';
import assert from 'node:assert/strict';
import { assertSandboxProviderConfig, resolveSandboxProviderKind } from '../../src/lib/server/opencode/sandbox-provider-config.ts';

test('resolveSandboxProviderKind requires explicit config in production', () => {
	assert.throws(
		() => resolveSandboxProviderKind({ requested: undefined, hasDaytonaApiKey: false, hasCloudflareBinding: false, dev: false }),
		/SANDBOX_PROVIDER is not configured/
	);
});

test('resolveSandboxProviderKind allows local default in dev', () => {
	assert.equal(resolveSandboxProviderKind({ requested: undefined, hasDaytonaApiKey: false, hasCloudflareBinding: false, dev: true }), 'local');
});

test('resolveSandboxProviderKind rejects unknown provider', () => {
	assert.throws(
		() => resolveSandboxProviderKind({ requested: 'bogus', hasDaytonaApiKey: false, hasCloudflareBinding: false, dev: true }),
		/must be "daytona", "cloudflare", or "local"/
	);
});

test('resolveSandboxProviderKind accepts cloudflare when explicit', () => {
	assert.equal(resolveSandboxProviderKind({ requested: 'cloudflare', hasDaytonaApiKey: false, hasCloudflareBinding: true, dev: false }), 'cloudflare');
});

test('assertSandboxProviderConfig rejects local in production', () => {
	assert.throws(
		() => assertSandboxProviderConfig('local', { hasDaytonaApiKey: false, hasCloudflareBinding: false, dev: false }),
		/not allowed in production/
	);
});

test('assertSandboxProviderConfig requires Daytona key', () => {
	assert.throws(
		() => assertSandboxProviderConfig('daytona', { hasDaytonaApiKey: false, hasCloudflareBinding: false, dev: true }),
		/requires DAYTONA_API_KEY/
	);
});

test('assertSandboxProviderConfig requires Cloudflare binding', () => {
	assert.throws(
		() => assertSandboxProviderConfig('cloudflare', { hasDaytonaApiKey: false, hasCloudflareBinding: false, dev: false }),
		/requires the Cloudflare workspace binding/
	);
});
