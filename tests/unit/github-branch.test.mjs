import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGitHubBranch } from '../../src/lib/server/github-branch.ts';
const sha = 'a'.repeat(40);
test('creates branch from exact resolved commit without leaking token', async () => {
 let calls = 0;
 const result = await createGitHubBranch('owner/repo', 'feature/base', 'feature/new', 'fake-token', async (url, options) => {
  calls++;
  assert.equal(options.redirect, 'error');
  assert.equal(options.headers.Authorization, 'Bearer fake-token');
  if (calls === 1) { assert.equal(url, 'https://api.github.com/repos/owner/repo/branches/feature%2Fbase'); return Response.json({ commit: { sha } }); }
  assert.equal(url, 'https://api.github.com/repos/owner/repo/git/refs');
  assert.deepEqual(JSON.parse(options.body), { ref: 'refs/heads/feature/new', sha });
  return Response.json({ ref: 'refs/heads/feature/new', object: { sha } });
 });
 assert.deepEqual(result, { name: 'feature/new', sha });
 assert.equal(calls, 2);
});
test('invalid input and provider responses fail closed', async () => {
 for (const name of ['../other', 'head:other', 'space here']) await assert.rejects(createGitHubBranch('owner/repo', 'main', name, 'fake-token'));
 await assert.rejects(createGitHubBranch('attacker.example/repo/extra', 'main', 'new', 'fake-token'));
 await assert.rejects(createGitHubBranch('owner/repo', 'main', 'new', 'fake-token', async () => new Response('sensitive provider error', {status: 403})), e => !e.message.includes('sensitive'));
 await assert.rejects(createGitHubBranch('owner/repo', 'main', 'new', 'fake-token', async () => Response.json({commit: {sha:'invalid'}})), /invalid base commit/);
});
