import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const source = await readFile(new URL('../../prototypes/cloudflare-sandbox/workspace.ts', import.meta.url), 'utf8');
const script = source.match(/const SCRIPT = String\.raw`([\s\S]*?)`;/)?.[1];
assert.ok(script, 'workspace file script exists');

test('workspace file operations refuse symlink escape and omit secret files from export', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'vibe-cf-files-'));
  const project = join(temp, 'project');
  const outside = join(temp, 'outside');
  await mkdir(project); await mkdir(outside);
  try {
    await writeFile(join(project, 'code.js'), 'useful source');
    await writeFile(join(project, '.env'), 'test-placeholder');
    await symlink(outside, join(project, 'escape'));
    const python = script.replaceAll('/workspace/project', project);
    const run = (request) => spawnSync('python3', ['-c', python], { input: JSON.stringify(request), encoding: 'utf8' });
    assert.notEqual(run({ action: 'write', path: 'escape/secret', data: 'eA==' }).status, 0);
    const archive = run({ action: 'export' });
    assert.equal(archive.status, 0);
    const inspect = spawnSync('python3', ['-c', 'import base64,io,sys,tarfile; print("\\n".join(tarfile.open(fileobj=io.BytesIO(base64.b64decode(sys.stdin.read())),mode="r:gz").getnames()))'], { input: archive.stdout, encoding: 'utf8' });
    assert.match(inspect.stdout, /code\.js/);
    assert.doesNotMatch(inspect.stdout, /\.env|escape/);
  } finally { await rm(temp, { recursive: true, force: true }); }
});

test('concurrent symlink swaps cannot redirect a workspace write outside its root', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'vibe-cf-race-'));
  const project = join(temp, 'project');
  const outside = join(temp, 'outside');
  await mkdir(project); await mkdir(outside);
  try {
    await writeFile(join(outside, 'victim'), 'original');
    const race = String.raw`
import os,sys,threading,subprocess,json
project,outside,script=sys.argv[1:]
stop=threading.Event()
def swap():
 while not stop.is_set():
  try:
   os.symlink(os.path.join(outside,'victim'),os.path.join(project,'link.tmp'))
   os.replace(os.path.join(project,'link.tmp'),os.path.join(project,'entry'))
   with open(os.path.join(project,'regular.tmp'),'w') as f: f.write('x')
   os.replace(os.path.join(project,'regular.tmp'),os.path.join(project,'entry'))
  except FileExistsError: pass
t=threading.Thread(target=swap);t.start()
try:
 for _ in range(100): subprocess.run([sys.executable,'-c',script],input=json.dumps({'action':'write','path':'entry','data':'d3Jvbmc='}),text=True,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
finally: stop.set();t.join()
`;
    const child = spawnSync('python3', ['-c', race, project, outside, script.replaceAll('/workspace/project', project)], { encoding: 'utf8', timeout: 15000 });
    assert.equal(child.status, 0, child.stderr);
    assert.equal(await readFile(join(outside, 'victim'), 'utf8'), 'original');
  } finally { await rm(temp, { recursive: true, force: true }); }
});

test('snapshot restore rejects traversal and symlink destinations', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'vibe-cf-restore-'));
  const project = join(temp, 'project');
  const outside = join(temp, 'outside');
  await mkdir(project); await mkdir(outside);
  try {
    await symlink(outside, join(project, 'escape'));
    const build = (name) => spawnSync('python3', ['-c', 'import base64,io,sys,tarfile; b=io.BytesIO(); t=tarfile.open(fileobj=b,mode="w:gz"); x=tarfile.TarInfo(sys.argv[1]); x.size=1; t.addfile(x,io.BytesIO(b"x")); t.close(); print(base64.b64encode(b.getvalue()).decode())', name], { encoding: 'utf8' }).stdout.trim();
    const run = (name) => spawnSync('python3', ['-c', script.replaceAll('/workspace/project', project)], { input: JSON.stringify({ action: 'restore', data: build(name) }), encoding: 'utf8' });
    assert.notEqual(run('../outside/evil').status, 0);
    assert.notEqual(run('escape/evil').status, 0);
    await unlink(join(project, 'escape'));
    await writeFile(join(project, 'existing'), 'preserve');
    assert.notEqual(run('nested/good').status, 0);
    assert.equal(await readFile(join(project, 'existing'), 'utf8'), 'preserve');
    await unlink(join(project, 'existing'));
    assert.equal(run('nested/good').status, 0);
    assert.equal(await readFile(join(project, 'nested', 'good'), 'utf8'), 'x');
  } finally { await rm(temp, { recursive: true, force: true }); }
});

test('kitchen guidance is updated, scoped, and stale selections removed', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'vibe-cf-guidance-'));
  const project = join(temp, 'project');
  await mkdir(project);
  try {
    const run = (guidance, skills) => spawnSync('python3', ['-c', script.replaceAll('/workspace/project', project)], { input: JSON.stringify({ action: 'guidance', guidance, skills }), encoding: 'utf8' });
    assert.equal(run('Use plain English', [{ id: 'test', content: 'first' }]).status, 0);
    assert.match(await readFile(join(project, '.opencode/skills/general-guidance/SKILL.md'), 'utf8'), /Use plain English/);
    assert.equal(await readFile(join(project, '.opencode/skills/kitchen-test/SKILL.md'), 'utf8'), 'first');
    assert.equal(run('New guidance', []).status, 0);
    await assert.rejects(readFile(join(project, '.opencode/skills/kitchen-test/SKILL.md')));
  } finally { await rm(temp, { recursive: true, force: true }); }
});
