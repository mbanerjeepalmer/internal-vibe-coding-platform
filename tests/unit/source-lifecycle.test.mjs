import { test } from 'node:test';
import assert from 'node:assert/strict';
import { restoreIfNeeded, saveBeforeDestroy, validateSourceArchive } from '../../src/lib/server/source-lifecycle.ts';
import { gzipSync } from 'node:zlib';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

test('restore failure leaves marker pending and retry restores before completing', async () => {
  let marker = false;
  let reads = 0;
  const events = [];
  const ops = {
    needed: true,
    markPending: async () => { marker = true; events.push('pending'); },
    load: async () => { reads++; if (reads === 1) throw new Error('R2 unavailable'); return new Uint8Array([1]); },
    restore: async bytes => { assert.deepEqual([...bytes], [1]); events.push('restore'); },
    markComplete: async () => { marker = false; events.push('complete'); }
  };
  await assert.rejects(restoreIfNeeded(ops), /R2 unavailable/);
  assert.equal(marker, true);
  await restoreIfNeeded(ops);
  assert.equal(marker, false);
  assert.deepEqual(events, ['pending', 'pending', 'restore', 'complete']);
});

test('a missing snapshot completes initialization but an existing workspace is never reloaded', async () => {
  const events = [];
  const ops = { needed: true, markPending: async () => events.push('pending'), load: async () => null,
    restore: async () => { throw new Error('unexpected restore'); }, markComplete: async () => events.push('complete') };
  await restoreIfNeeded(ops);
  await restoreIfNeeded({ ...ops, needed: false });
  assert.deepEqual(events, ['pending', 'complete']);
});

test('failed backup preserves the sandbox and success checkpoints before teardown', async () => {
  const events = [];
  const ops = { save: async () => { events.push('save'); throw new Error('backup failed'); },
    destroy: async () => events.push('destroy'), markDestroyed: async () => events.push('mark') };
  await assert.rejects(saveBeforeDestroy(ops), /backup failed/);
  assert.deepEqual(events, ['save']);
  await saveBeforeDestroy({ ...ops, save: async () => events.push('save') });
  assert.deepEqual(events, ['save', 'save', 'destroy', 'mark']);
});

test('accepts tar produced by the sandbox export command', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vibe-archive-test-'));
  try {
    await mkdir(join(dir, 'src'));
    await writeFile(join(dir, 'src', 'main.js'), 'hello');
    const archive = execFileSync('tar', ['-czf', '-', '-C', dir, '.']);
    await validateSourceArchive(archive);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

function archiveWithEntry(name, type = '0') {
  const h = Buffer.alloc(512);
  h.write(name, 0, 100, 'utf8');
  h.write('0000644\0', 100, 8, 'ascii');
  h.write('00000000000\0', 124, 12, 'ascii');
  h.fill(32, 148, 156); h.write(type, 156);
  const sum = h.reduce((a, b) => a + b, 0);
  h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
  return gzipSync(Buffer.concat([h, Buffer.alloc(1024)]));
}

test('rejects traversal, absolute paths, symlinks and malformed archives', async () => {
  for (const archive of [archiveWithEntry('../escape'), archiveWithEntry('/tmp/escape'),
    archiveWithEntry('link', '2'), archiveWithEntry('hardlink', '1'), gzipSync(Buffer.alloc(100))]) {
    await assert.rejects(validateSourceArchive(archive));
  }
});
