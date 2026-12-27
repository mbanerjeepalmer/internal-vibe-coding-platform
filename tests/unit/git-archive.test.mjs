import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  gitBlobSha,
  gunzipArchive,
  parseGzipTarArchive,
  parseTarArchive,
  serializeGzipTarArchive
} from '../../src/lib/server/git/archive.ts';
import {
  GitSourceError,
  parseRepository,
  validateBranch,
  validateCommit,
  validateGitPath
} from '../../src/lib/server/git/model.ts';
import { diffGitSource } from '../../src/lib/server/git/source-sync.ts';
import {
  bytes,
  decoder,
  gzipArchive,
  paxEntry,
  tarArchive,
  tarEntry
} from './helpers/git-archive.mjs';

const repeat = (character) => character.repeat(40);

test('repository, branch, commit, and path validation fail closed', () => {
  assert.deepEqual(parseRepository('https://github.com/Owner/project.git'), { owner: 'Owner', repo: 'project' });
  assert.deepEqual(parseRepository('owner/project'), { owner: 'owner', repo: 'project' });
  for (const value of [
    'https://token@github.com/owner/project',
    'https://example.com/owner/project',
    'owner/project/extra',
    'owner'
  ]) {
    assert.throws(() => parseRepository(value), GitSourceError);
  }
  assert.equal(validateBranch('feat/language-lab'), 'feat/language-lab');
  for (const value of ['../main', 'feat//bad', '-bad', 'feat/{bad}', ''] ) {
    assert.throws(() => validateBranch(value), GitSourceError);
  }
  assert.equal(validateCommit(repeat('A')), repeat('a'));
  assert.throws(() => validateCommit('abc123'), GitSourceError);
  assert.equal(validateGitPath('./src//index.js'), 'src/index.js');
  for (const value of ['../secret', '/absolute', 'a/../../secret', 'a\\b', '.git/config']) {
    assert.throws(() => validateGitPath(value), GitSourceError);
  }
});

test('Git blob SHA uses the canonical Git header', async () => {
  assert.equal(await gitBlobSha(new Uint8Array()), 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391');
  assert.equal(await gitBlobSha(bytes('hello\n')), 'ce013625030ba8dba906f756967f9e9ca394464a');
});

test('clone archives strip their root and preserve executable modes', async () => {
  const archive = gzipArchive([
    tarEntry({ path: 'owner-repo-abc123/', type: '5' }),
    tarEntry({ path: 'owner-repo-abc123/README.md', data: '# Hello\n' }),
    tarEntry({ path: 'owner-repo-abc123/run.sh', data: '#!/bin/sh\n', mode: 0o755 })
  ]);
  const files = await parseGzipTarArchive(archive, { stripComponents: 1 });
  assert.deepEqual(files.map((file) => [file.path, file.mode, decoder.decode(file.data)]), [
    ['README.md', '100644', '# Hello\n'],
    ['run.sh', '100755', '#!/bin/sh\n']
  ]);
});

test('normalized workspace archives round-trip through gzip and PAX', async () => {
  const original = [
    { path: 'README.md', mode: '100644', data: bytes('# Hello\n') },
    { path: `${'nested/'.repeat(20)}run.sh`, mode: '100755', data: bytes('#!/bin/sh\n') }
  ];
  const archive = await serializeGzipTarArchive(original);
  const restored = await parseGzipTarArchive(archive);
  assert.deepEqual(restored.map((file) => [file.path, file.mode, decoder.decode(file.data)]), [
    ['README.md', '100644', '# Hello\n'],
    [`${'nested/'.repeat(20)}run.sh`, '100755', '#!/bin/sh\n']
  ]);
});

test('PAX long paths are supported', async () => {
  const longPath = `owner-repo-abc123/${'nested/'.repeat(20)}file.txt`;
  const archive = gzipArchive([
    paxEntry(longPath),
    tarEntry({ path: 'fallback', data: 'long path' })
  ]);
  const files = await parseGzipTarArchive(archive, { stripComponents: 1 });
  assert.equal(files.length, 1);
  assert.equal(files[0].path, `${'nested/'.repeat(20)}file.txt`);
  assert.equal(decoder.decode(files[0].data), 'long path');
});

test('unsafe, sensitive, linked, duplicate, and oversized archives are rejected', async () => {
  const cases = [
    [tarEntry({ path: 'root/../escape', data: 'bad' })],
    [tarEntry({ path: 'root/.env', data: 'SECRET=value' })],
    [tarEntry({ path: 'root/link', type: '2', linkname: '../../secret' })],
    [tarEntry({ path: 'root/same', data: 'one' }), tarEntry({ path: 'root/same', data: 'two' })]
  ];
  for (const entries of cases) {
    await assert.rejects(() => parseGzipTarArchive(gzipArchive(entries), { stripComponents: 1 }), GitSourceError);
  }
  await assert.rejects(
    () => parseGzipTarArchive(gzipArchive([tarEntry({ path: 'root/large', data: 'too large' })]), {
      stripComponents: 1,
      maxFileBytes: 2
    }),
    /limit/
  );
  const compressed = gzipArchive([tarEntry({ path: 'root/file', data: 'hello' })]);
  await assert.rejects(() => gunzipArchive(compressed, { compressedBytes: 1 }), /too large/);
  const corrupted = tarArchive([tarEntry({ path: 'bad' })]);
  corrupted[0] ^= 1;
  assert.throws(() => parseTarArchive(corrupted), /checksum/);
});

test('source diff preserves unchanged and exporter-excluded remote files', async () => {
  const same = bytes('same\n');
  const changed = bytes('before\n');
  const base = [
    { path: 'same.txt', mode: '100644', type: 'blob', sha: await gitBlobSha(same) },
    { path: 'changed.txt', mode: '100644', type: 'blob', sha: await gitBlobSha(changed) },
    { path: 'deleted.txt', mode: '100644', type: 'blob', sha: repeat('1') },
    { path: 'dist/generated.js', mode: '100644', type: 'blob', sha: repeat('2') },
    { path: '.env', mode: '100644', type: 'blob', sha: repeat('3') },
    { path: '.wrangler.vibe.jsonc', mode: '100644', type: 'blob', sha: repeat('4') },
    { path: 'src', mode: '040000', type: 'tree', sha: repeat('4') }
  ];
  const changes = await diffGitSource(base, [
    { path: 'same.txt', mode: '100644', data: same },
    { path: 'changed.txt', mode: '100644', data: bytes('after\n') },
    { path: 'new.txt', mode: '100755', data: bytes('new\n') }
  ]);
  assert.deepEqual(changes.map((change) => [change.path, change.data === null, change.mode]), [
    ['changed.txt', false, '100644'],
    ['deleted.txt', true, '100644'],
    ['new.txt', false, '100755']
  ]);
});

test('source diff rejects symlinks, submodules, and sensitive workspace files', async () => {
  await assert.rejects(
    () => diffGitSource([{ path: 'link', mode: '120000', type: 'blob', sha: repeat('1') }], []),
    /Symbolic links/
  );
  await assert.rejects(
    () => diffGitSource([{ path: 'module', mode: '160000', type: 'commit', sha: repeat('1') }], []),
    /submodules/
  );
  await assert.rejects(
    () => diffGitSource([], [{ path: '.env', mode: '100644', data: bytes('SECRET=value') }]),
    /sensitive/
  );
});
