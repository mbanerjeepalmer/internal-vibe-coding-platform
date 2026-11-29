import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, mkdir, writeFile, symlink, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {packageArtifact} from '../../scripts/package-prototype-artifact.mjs';

test('packages built modules and binary assets without running project code',async()=>{
 const root=await mkdtemp(join(tmpdir(),'vibe-artifact-'));
 try {
  const modules=join(root,'modules'), assets=join(root,'assets');
  await mkdir(modules); await mkdir(assets);
  await writeFile(join(modules,'index.js'),'export default {}');
  await writeFile(join(assets,'index.html'),'<h1>Hello</h1>');
  const result=JSON.parse(await packageArtifact(modules,'index.js',assets));
  assert.equal(result.entrypoint,'index.js');
  assert.equal(result.modules['index.js'],'export default {}');
  assert.deepEqual(result.assets['/index.html'],{contentBase64:'PGgxPkhlbGxvPC9oMT4=',contentType:'text/html'});
  await assert.rejects(packageArtifact(modules,'missing.js',assets),/entrypoint/);
  await symlink('/etc/passwd',join(assets,'evil'));
  await assert.rejects(packageArtifact(modules,'index.js',assets),/Symbolic links/);
 } finally {await rm(root,{recursive:true,force:true});}
});


test('rejects symlink roots and nested symlink directories',async()=>{
 const root=await mkdtemp(join(tmpdir(),'vibe-race-'));
 try {
  const modules=join(root,'modules');
  await mkdir(modules);
  await writeFile(join(modules,'index.js'),'export default {}');
  const linkedRoot=join(root,'linked-root');
  await symlink(modules,linkedRoot);
  await assert.rejects(packageArtifact(linkedRoot,'index.js'));
  await symlink('/etc',join(modules,'nested'));
  await assert.rejects(packageArtifact(modules,'index.js'),/Symbolic links/);
 } finally {await rm(root,{recursive:true,force:true});}
});
