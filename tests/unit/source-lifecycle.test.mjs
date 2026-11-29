import { test } from 'node:test';
import assert from 'node:assert/strict';
import { restoreIfNeeded, saveBeforeDestroy } from '../../src/lib/server/source-lifecycle.ts';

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
