import { test } from 'node:test';
import assert from 'node:assert/strict';
import { captureGitHubWorkspace } from '../../src/lib/server/github-workspace.ts';
const id='12345678-1234-1234-1234-123456789abc', directory='github-import-'+id;
test('captures binary bytes and mode as git blobs without revealing credentials',async()=>{
 let command='';const provider={executeProjectCommand:async(_id,c)=>{command=c;return {exitCode:0,output:JSON.stringify([{path:'run',mode:'100755',content:'AAEC/w=='}])}}};
 const result=await captureGitHubWorkspace(provider,id,directory);assert.equal(result[0].mode,'100755');assert.equal(result[0].sha.length,40);assert(!command.includes('GITHUB_TOKEN'));
});
test('rejects secrets, duplicate entries, traversal and malformed output',async()=>{
 const capture=output=>captureGitHubWorkspace({executeProjectCommand:async()=>({exitCode:0,output})},id,directory);
 for(const entry of [{path:'.env.local',mode:'100644',content:'YQ=='},{path:'../x',mode:'100644',content:'YQ=='},{path:'x',mode:'120000',content:'YQ=='},{path:'x',mode:'100644',content:'!'}]) await assert.rejects(capture(JSON.stringify([entry])));
 await assert.rejects(capture(JSON.stringify([{path:'x',mode:'100644',content:'YQ=='},{path:'x',mode:'100644',content:'YQ=='}])));await assert.rejects(capture('not json'));
});
test('real scanner captures nested binary and rejects symlink escape',async()=>{
 const fs=await import('node:fs/promises'), os=await import('node:os'), path=await import('node:path');
 const {execFile}=await import('node:child_process');const {promisify}=await import('node:util');const exec=promisify(execFile);
 const tmp=await fs.mkdtemp(path.join(os.tmpdir(),'vk-git-capture-'));const root=path.join(tmp,directory);
 try {
  await fs.mkdir(path.join(root,'nested'),{recursive:true});await fs.writeFile(path.join(root,'nested','binary'),Buffer.from([0,1,255]));
  const provider={executeProjectCommand:async(_id,cmd)=>{try{const {stdout}=await exec('sh',['-c',cmd],{cwd:tmp});return {exitCode:0,output:stdout}}catch(e){return {exitCode:1,output:String(e.stderr)}}}};
  const files=await captureGitHubWorkspace(provider,id,directory);assert.equal(files[0].content,'AAH/');assert.equal(files[0].path,'nested/binary');
  await fs.symlink('/etc',path.join(root,'escape'));await assert.rejects(captureGitHubWorkspace(provider,id,directory),/capture failed/);
 } finally {await fs.rm(tmp,{recursive:true,force:true});}
});
