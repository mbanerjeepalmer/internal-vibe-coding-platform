import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cloneWorkspace, pullWorkspace, pushWorkspace } from '../../src/lib/server/git/sync.ts';
import { parseGzipTarArchive, serializeGzipTarArchive } from '../../src/lib/server/git/archive.ts';
import { GitSourceError } from '../../src/lib/server/git/model.ts';
import { bytes } from './helpers/git-archive.mjs';

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const appId = '13d9fc52-4049-437e-87f2-82c125c950ad';

function repository(baseCommit = A) {
  return {
    appId,
    owner: 'owner',
    name: 'repo',
    repo: 'repo',
    branch: 'main',
    baseCommit,
    remoteCommit: baseCommit,
    deployedCommit: null,
    linkedBy: 'chef',
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString()
  };
}

function fixture({ base = A, localChanges = [], markResult = true } = {}) {
  let currentRepository = repository(base);
  let workspaceFiles = [{ path: 'local.txt', mode: '100644', data: bytes('local\n') }];
  const remoteFiles = [{ path: 'remote.txt', mode: '100755', data: bytes('remote\n') }];
  const calls = [];
  let pushInput;
  const provider = {
    getOrCreateSandbox: async () => ({}),
    exportSource: async () => serializeGzipTarArchive(workspaceFiles),
    replaceSourceFromArchive: async (id, archive, options) => {
      calls.push(['replace', id, options.sourceMode, await parseGzipTarArchive(archive)]);
    }
  };
  const client = {
    clone: async () => {
      calls.push(['clone']);
      return { commit: B, files: remoteFiles };
    },
    diff: async () => localChanges,
    push: async (input) => {
      pushInput = input;
      calls.push(['push']);
      return { commit: B, changed: true, changeCount: 1 };
    }
  };
  const store = {
    getRepository: async () => currentRepository,
    markSynced: async (expectedBase, newHead) => {
      calls.push(['mark', expectedBase, newHead]);
      if (!markResult) return false;
      currentRepository = { ...currentRepository, baseCommit: newHead, remoteCommit: newHead };
      return true;
    },
    checkpoint: async () => {
      calls.push(['checkpoint']);
      return null;
    }
  };
  return {
    calls,
    provider,
    client,
    store,
    remoteFiles,
    get pushInput() { return pushInput; },
    set workspaceFiles(files) { workspaceFiles = files; },
    input: {
      appId,
      repository: currentRepository,
      client,
      provider,
      options: { sourceMode: 'git' },
      store
    }
  };
}

test('initial clone requires explicit workspace replacement confirmation', async () => {
  const { input, calls } = fixture({ base: null });
  await assert.rejects(
    () => cloneWorkspace({ ...input, replaceWorkspace: false }),
    (error) => error instanceof GitSourceError && error.code === 'WORKSPACE_DIRTY'
  );
  assert.deepEqual(calls, []);
});

test('initial clone replaces files, marks the base, and checkpoints', async () => {
  const { input, calls, remoteFiles } = fixture({ base: null });
  const result = await cloneWorkspace({ ...input, replaceWorkspace: true });
  assert.equal(result.commit, B);
  assert.equal(result.repository.baseCommit, B);
  assert.equal(result.checkpointWarning, null);
  assert.deepEqual(calls.map((call) => call[0]), ['clone', 'replace', 'mark', 'checkpoint']);
  assert.deepEqual(calls[1][3], remoteFiles);
  assert.deepEqual(calls[2], ['mark', null, B]);
});

test('pull refuses to overwrite dirty workspace changes by default', async () => {
  const { input, calls } = fixture({ localChanges: [{ path: 'local.txt' }] });
  await assert.rejects(
    () => pullWorkspace({ ...input, discardChanges: false, canDiscard: true }),
    (error) => error instanceof GitSourceError && error.code === 'WORKSPACE_DIRTY'
  );
  assert.deepEqual(calls, []);
});

test('only a Head Chef can explicitly discard dirty changes', async () => {
  const { input, calls } = fixture({ localChanges: [{ path: 'local.txt' }] });
  await assert.rejects(
    () => pullWorkspace({ ...input, discardChanges: true, canDiscard: false }),
    (error) => error instanceof GitSourceError && error.code === 'UNAUTHORIZED'
  );
  assert.deepEqual(calls, []);
});

test('clean pull advances the exact expected base', async () => {
  const { input, calls } = fixture();
  const result = await pullWorkspace({ ...input, discardChanges: false, canDiscard: false });
  assert.equal(result.discardedChanges, 0);
  assert.equal(result.repository.baseCommit, B);
  assert.deepEqual(calls.map((call) => call[0]), ['clone', 'replace', 'mark', 'checkpoint']);
  assert.deepEqual(calls[2], ['mark', A, B]);
});

test('confirmed dirty pull reports discarded changes', async () => {
  const { input, calls } = fixture({ localChanges: [{ path: 'local.txt' }] });
  const result = await pullWorkspace({ ...input, discardChanges: true, canDiscard: true });
  assert.equal(result.discardedChanges, 1);
  assert.deepEqual(calls.map((call) => call[0]), ['clone', 'replace', 'mark', 'checkpoint']);
});

test('clone restores previous source when D1 rejects the new base', async () => {
  const { input, calls } = fixture({ base: null, markResult: false });
  await assert.rejects(
    () => cloneWorkspace({ ...input, replaceWorkspace: true }),
    { code: 'REMOTE_CHANGED' }
  );
  assert.deepEqual(calls.map((call) => call[0]), ['clone', 'replace', 'mark', 'replace']);
  assert.equal(calls[3][3][0].path, 'local.txt');
});

test('pull restores previous source when D1 fails before committing', async () => {
  const { input, calls } = fixture();
  input.store.markSynced = async () => { throw new Error('D1 unavailable'); };
  await assert.rejects(
    () => pullWorkspace({ ...input, discardChanges: false, canDiscard: false }),
    { code: 'REMOTE_CHANGED' }
  );
  assert.equal(calls.at(-1)[3][0].path, 'local.txt');
});

test('pull keeps new source when D1 committed despite a failed response', async () => {
  const { input, calls } = fixture();
  const markSynced = input.store.markSynced;
  input.store.markSynced = async (...args) => {
    await markSynced(...args);
    throw new Error('Response lost');
  };
  const result = await pullWorkspace({ ...input, discardChanges: false, canDiscard: false });
  assert.equal(result.repository.baseCommit, B);
  assert.deepEqual(calls.map((call) => call[0]), ['clone', 'replace', 'mark', 'checkpoint']);
});

test('push uses the recorded base and current user author', async () => {
  const fixtureState = fixture();
  const author = { name: 'Chef', email: 'chef@example.com' };
  const result = await pushWorkspace({ ...fixtureState.input, message: 'Update app', author });
  assert.equal(result.result.commit, B);
  assert.equal(result.repository.baseCommit, B);
  assert.equal(fixtureState.pushInput.expectedHead, A);
  assert.equal(fixtureState.pushInput.message, 'Update app');
  assert.deepEqual(fixtureState.pushInput.author, author);
  assert.equal(fixtureState.pushInput.files[0].path, 'local.txt');
  assert.deepEqual(fixtureState.calls.at(-2), ['mark', A, B]);
});

test('a metadata race after push is surfaced as a conflict', async () => {
  const { input } = fixture({ markResult: false });
  await assert.rejects(
    () => pushWorkspace({
      ...input,
      message: 'Update app',
      author: { name: 'Chef', email: 'chef@example.com' }
    }),
    (error) => error instanceof GitSourceError && error.code === 'REMOTE_CHANGED' && error.message.includes(B.slice(0, 12))
  );
});

test('pull and push require an initial clone', async () => {
  const { input, calls } = fixture({ base: null });
  await assert.rejects(
    () => pullWorkspace({ ...input, discardChanges: false, canDiscard: true }),
    (error) => error instanceof GitSourceError && error.code === 'SYNC_REQUIRED'
  );
  await assert.rejects(
    () => pushWorkspace({ ...input, message: 'Update', author: { name: 'Chef', email: 'chef@example.com' } }),
    (error) => error instanceof GitSourceError && error.code === 'SYNC_REQUIRED'
  );
  assert.deepEqual(calls, []);
});
