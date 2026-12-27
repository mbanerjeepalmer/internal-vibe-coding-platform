import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, stat, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { replaceLocalSourceFromArchive } from '../../src/lib/server/opencode/local-source.ts';
import { serializeGzipTarArchive } from '../../src/lib/server/git/archive.ts';
import { bytes } from './helpers/git-archive.mjs';

test('local archive replacement preserves the directory inode and replaces source safely', async (context) => {
  const cwd = await mkdtemp(join(tmpdir(), 'vibe-local-source-test-'));
  context.after(() => rm(cwd, { recursive: true, force: true }));
  await writeFile(join(cwd, 'old.txt'), 'old');
  const originalInode = (await stat(cwd)).ino;
  const archive = await serializeGzipTarArchive([
    { path: 'src/index.js', mode: '100755', data: bytes('export default 42;\n') },
    { path: 'README.md', mode: '100644', data: bytes('# New source\n') }
  ]);

  await replaceLocalSourceFromArchive(cwd, archive);
  assert.equal((await stat(cwd)).ino, originalInode);
  assert.deepEqual((await readdir(cwd)).sort(), ['README.md', 'src']);
  assert.equal(await readFile(join(cwd, 'README.md'), 'utf8'), '# New source\n');
  assert.equal(await readFile(join(cwd, 'src/index.js'), 'utf8'), 'export default 42;\n');
  assert.equal((await stat(join(cwd, 'src/index.js'))).mode & 0o111, 0o111);
});

test('an invalid replacement archive leaves existing files untouched', async (context) => {
  const cwd = await mkdtemp(join(tmpdir(), 'vibe-local-source-test-'));
  context.after(() => rm(cwd, { recursive: true, force: true }));
  await writeFile(join(cwd, 'keep.txt'), 'keep');
  await assert.rejects(
    () => replaceLocalSourceFromArchive(cwd, new Uint8Array([1, 2, 3])),
    /Invalid|gzip|archive/
  );
  assert.deepEqual(await readdir(cwd), ['keep.txt']);
  assert.equal(await readFile(join(cwd, 'keep.txt'), 'utf8'), 'keep');
});
