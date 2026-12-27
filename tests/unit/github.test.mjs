import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GitHubClient } from '../../src/lib/server/git/github.ts';
import { gitBlobSha } from '../../src/lib/server/git/archive.ts';
import { GitSourceError } from '../../src/lib/server/git/model.ts';
import { bytes, gzipArchive, jsonResponse, tarEntry } from './helpers/git-archive.mjs';

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const TREE = '1'.repeat(40);
const BLOB = '2'.repeat(40);
const NEW_TREE = '3'.repeat(40);
const NEW_COMMIT = '4'.repeat(40);
const token = 'test-only-token';

function fixture(handler) {
  const calls = [];
  const fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    const headers = new Headers(init.headers);
    const call = { url, method: init.method ?? 'GET', headers, body: init.body };
    calls.push(call);
    assert.equal(headers.get('authorization'), `Bearer ${token}`);
    assert.equal(headers.get('user-agent'), 'Vibe-Kitchen/1.0');
    assert.equal(url.hostname, 'api.github.com');
    assert.equal(url.href.includes(token), false);
    return handler(call);
  };
  return { calls, client: new GitHubClient({ token, fetch }) };
}

test('clone resolves the branch head and validates the downloaded archive', async () => {
  const archive = gzipArchive([
    tarEntry({ path: 'owner-repo-a/', type: '5' }),
    tarEntry({ path: 'owner-repo-a/index.js', data: 'export default 42;\n' })
  ]);
  const { client, calls } = fixture(({ url }) => {
    if (url.pathname.endsWith('/branches/main')) return jsonResponse({ commit: { sha: A } });
    if (url.pathname.endsWith(`/tarball/${A}`)) return new Response(archive);
    throw new Error(`Unexpected ${url}`);
  });
  const result = await client.clone({ owner: 'owner', repo: 'repo', branch: 'main' });
  assert.equal(result.commit, A);
  assert.equal(result.files.length, 1);
  assert.equal(result.files[0].path, 'index.js');
  assert.equal(calls.length, 2);
});

test('push refuses to write when the remote head moved', async () => {
  const { client, calls } = fixture(() => jsonResponse({ commit: { sha: B } }));
  await assert.rejects(
    () => client.push({
      repository: { owner: 'owner', repo: 'repo', branch: 'main' },
      expectedHead: A,
      message: 'Update app',
      author: { name: 'Chef', email: 'chef@example.com' },
      files: []
    }),
    (error) => error instanceof GitSourceError && error.code === 'REMOTE_CHANGED'
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'GET');
});

test('push creates a parented commit and a non-forced ref update', async () => {
  const same = bytes('same\n');
  const added = bytes('new file\n');
  const requests = [];
  const { client, calls } = fixture(async (call) => {
    const { url, method } = call;
    requests.push(call);
    if (method === 'GET' && url.pathname.endsWith('/branches/main')) {
      return jsonResponse({ commit: { sha: A } });
    }
    if (method === 'GET' && url.pathname.endsWith(`/git/commits/${A}`)) {
      return jsonResponse({ sha: A, tree: { sha: TREE } });
    }
    if (method === 'GET' && url.pathname.endsWith(`/git/trees/${TREE}`)) {
      return jsonResponse({
        sha: TREE,
        truncated: false,
        tree: [
          { path: 'same.txt', mode: '100644', type: 'blob', sha: await gitBlobSha(same) },
          { path: 'deleted.txt', mode: '100644', type: 'blob', sha: B }
        ]
      });
    }
    if (method === 'POST' && url.pathname.endsWith('/git/blobs')) {
      const body = JSON.parse(call.body);
      assert.equal(body.encoding, 'base64');
      assert.equal(Buffer.from(body.content, 'base64').toString(), 'new file\n');
      return jsonResponse({ sha: BLOB }, 201);
    }
    if (method === 'POST' && url.pathname.endsWith('/git/trees')) {
      const body = JSON.parse(call.body);
      assert.equal(body.base_tree, TREE);
      assert.deepEqual(body.tree, [
        { path: 'deleted.txt', mode: '100644', type: 'blob', sha: null },
        { path: 'new.txt', mode: '100644', type: 'blob', sha: BLOB }
      ]);
      return jsonResponse({ sha: NEW_TREE }, 201);
    }
    if (method === 'POST' && url.pathname.endsWith('/git/commits')) {
      const body = JSON.parse(call.body);
      assert.equal(body.message, 'Update app');
      assert.equal(body.tree, NEW_TREE);
      assert.deepEqual(body.parents, [A]);
      assert.deepEqual(body.author, { name: 'Chef', email: 'chef@example.com' });
      return jsonResponse({ sha: NEW_COMMIT }, 201);
    }
    if (method === 'PATCH' && url.pathname.endsWith('/git/refs/heads/main')) {
      assert.deepEqual(JSON.parse(call.body), { sha: NEW_COMMIT, force: false });
      return jsonResponse({ sha: NEW_COMMIT });
    }
    throw new Error(`Unexpected ${method} ${url}`);
  });

  const result = await client.push({
    repository: { owner: 'owner', repo: 'repo', branch: 'main' },
    expectedHead: A,
    message: 'Update app',
    author: { name: 'Chef', email: 'chef@example.com' },
    files: [
      { path: 'same.txt', mode: '100644', data: same },
      { path: 'new.txt', mode: '100644', data: added }
    ]
  });
  assert.deepEqual(result, { commit: NEW_COMMIT, changed: true, changeCount: 2 });
  assert.equal(calls.filter((call) => call.method === 'POST' && call.url.pathname.endsWith('/git/blobs')).length, 1);
  assert.equal(requests.at(-1).method, 'PATCH');
});

test('push with no source changes creates no Git objects', async () => {
  const same = bytes('same\n');
  const { client, calls } = fixture(async ({ url, method }) => {
    assert.equal(method, 'GET');
    if (url.pathname.endsWith('/branches/main')) return jsonResponse({ commit: { sha: A } });
    if (url.pathname.endsWith(`/git/commits/${A}`)) return jsonResponse({ sha: A, tree: { sha: TREE } });
    if (url.pathname.endsWith(`/git/trees/${TREE}`)) {
      return jsonResponse({
        sha: TREE,
        truncated: false,
        tree: [{ path: 'same.txt', mode: '100644', type: 'blob', sha: await gitBlobSha(same) }]
      });
    }
    throw new Error(`Unexpected ${url}`);
  });
  const result = await client.push({
    repository: { owner: 'owner', repo: 'repo', branch: 'main' },
    expectedHead: A,
    message: 'No-op',
    author: { name: 'Chef', email: 'chef@example.com' },
    files: [{ path: 'same.txt', mode: '100644', data: same }]
  });
  assert.deepEqual(result, { commit: A, changed: false, changeCount: 0 });
  assert.equal(calls.length, 3);
});

test('repository creation is private by default and initialises a branch', async () => {
  const { client } = fixture(({ url, method, body }) => {
    assert.equal(url.pathname, '/user/repos');
    assert.equal(method, 'POST');
    assert.deepEqual(JSON.parse(body), {
      name: 'language-lab',
      private: true,
      auto_init: true
    });
    return jsonResponse({
      id: 1,
      name: 'language-lab',
      full_name: 'chef/language-lab',
      owner: { login: 'chef' },
      private: true,
      default_branch: 'main',
      description: null,
      html_url: 'https://github.com/chef/language-lab',
      updated_at: new Date(0).toISOString(),
      permissions: { pull: true, push: true, admin: true }
    }, 201);
  });
  const repository = await client.createRepository({ name: 'language-lab' });
  assert.equal(repository.fullName, 'chef/language-lab');
  assert.equal(repository.permissions.push, true);
});

test('default fetch is bound to globalThis for the Workers runtime', async () => {
  const originalFetch = globalThis.fetch;
  let receiver;
  globalThis.fetch = async function () {
    receiver = this;
    return jsonResponse({ login: 'chef', name: 'Chef', email: 'chef@example.com' });
  };
  try {
    const client = new GitHubClient({ token });
    await client.getAuthenticatedUser();
    assert.equal(receiver, globalThis);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
