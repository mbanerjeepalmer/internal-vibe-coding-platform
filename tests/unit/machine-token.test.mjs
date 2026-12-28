import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
	bearerMachineToken,
	generateMachineToken,
	hashMachineToken,
	isMachineTokenFormat
} from '../../src/lib/server/machine-token.ts';

test('machine tokens are high-entropy, formatted, and stored only as hashes', async () => {
	const first = await generateMachineToken();
	const second = await generateMachineToken();
	assert.notEqual(first.token, second.token);
	assert.equal(isMachineTokenFormat(first.token), true);
	assert.match(first.token, /^vk_machine_[A-Za-z0-9_-]{43}$/);
	assert.match(first.tokenHash, /^[0-9a-f]{64}$/);
	assert.equal(first.tokenHash, await hashMachineToken(first.token));
	assert.notEqual(first.tokenHash, second.tokenHash);
	assert.equal(first.tokenHash.includes(first.token), false);
});

test('machine auth accepts only one dedicated Bearer token', async () => {
	const { token } = await generateMachineToken();
	assert.equal(bearerMachineToken(`Bearer ${token}`), token);
	assert.equal(bearerMachineToken(`  Bearer ${token}  `), token);
	assert.equal(bearerMachineToken(`Basic ${token}`), null);
	assert.equal(bearerMachineToken(`Bearer ${token} extra`), null);
	assert.equal(bearerMachineToken('Bearer not-a-machine-token'), null);
	assert.equal(bearerMachineToken(null), null);
});
