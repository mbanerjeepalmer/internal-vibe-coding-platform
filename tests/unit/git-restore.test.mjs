import { test } from 'node:test';
import assert from 'node:assert/strict';
import { restoreGitWorkspace } from '../../src/lib/server/git/restore.ts';
import { parseGzipTarArchive } from '../../src/lib/server/git/archive.ts';
import { bytes } from './helpers/git-archive.mjs';

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);

test('a matching R2 checkpoint is restored without calling GitHub', async () => {
  const checkpoint = new Uint8Array([1, 2, 3]);
  let gitCalled = false;
  const result = await restoreGitWorkspace({
    baseCommit: A,
    checkpointCommit: A,
    loadCheckpoint: async () => checkpoint,
    loadCommit: async () => { gitCalled = true; return []; }
  });
  assert.deepEqual(result, checkpoint);
  assert.equal(gitCalled, false);
});

test('a checkpoint from another base is ignored in favour of the exact Git commit', async () => {
  let requestedCommit;
  const result = await restoreGitWorkspace({
    baseCommit: A,
    checkpointCommit: B,
    loadCheckpoint: async () => { throw new Error('must not read a mismatched checkpoint'); },
    loadCommit: async (commit) => {
      requestedCommit = commit;
      return [{ path: 'index.js', mode: '100644', data: bytes('exact\n') }];
    }
  });
  assert.equal(requestedCommit, A);
  const files = await parseGzipTarArchive(result);
  assert.equal(files.length, 1);
  assert.equal(files[0].path, 'index.js');
});

test('a missing matching checkpoint falls back to Git and an uncloned repo stays empty', async () => {
  let gitCalls = 0;
  const restored = await restoreGitWorkspace({
    baseCommit: A,
    checkpointCommit: A,
    loadCheckpoint: async () => null,
    loadCommit: async () => { gitCalls += 1; return []; }
  });
  assert.deepEqual(await parseGzipTarArchive(restored), []);
  assert.equal(gitCalls, 1);

  const empty = await restoreGitWorkspace({
    baseCommit: null,
    checkpointCommit: null,
    loadCheckpoint: async () => { throw new Error('must not load'); },
    loadCommit: async () => { throw new Error('must not clone'); }
  });
  assert.equal(empty, null);
});

test('checkpoint read failures are not silently converted into an empty workspace', async () => {
  await assert.rejects(
    () => restoreGitWorkspace({
      baseCommit: A,
      checkpointCommit: A,
      loadCheckpoint: async () => { throw new Error('R2 unavailable'); },
      loadCommit: async () => []
    }),
    /R2 unavailable/
  );
});
