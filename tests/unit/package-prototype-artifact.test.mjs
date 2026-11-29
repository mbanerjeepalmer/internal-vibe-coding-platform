import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, mkdir, writeFile, symlink, rm, lstat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {packageArtifact, readExpectedFile} from '../../scripts/package-prototype-artifact.mjs';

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


test('rejects file replacement and a symlink swapped after enumeration',async()=>{
 const root=await mkdtemp(join(tmpdir(),'vibe-race-'));
 try {
  const path=join(root,'file.js');
  await writeFile(path,'original');
  let info=await lstat(path);
  let expected={path,device:info.dev,inode:info.ino};
  await rm(path); await symlink('/etc/passwd',path);
  await assert.rejects(readExpectedFile(expected));
  await rm(path); await writeFile(path,'original'); info=await lstat(path);
  expected={path,device:info.dev,inode:info.ino};
  await rm(path); await writeFile(path,'replacement');
  await assert.rejects(readExpectedFile(expected),/changed/);
 } finally {await rm(root,{recursive:true,force:true});}
});
