import { test } from 'node:test';
import assert from 'node:assert/strict';
import { publishGitHubChanges, validateGitHubCommit } from '../../src/lib/server/github-commit.ts';
const head='a'.repeat(40), tree='b'.repeat(40), blob='c'.repeat(40), nextTree='d'.repeat(40), commit='e'.repeat(40);
const input={repository:'owner/repo',branch:'feature/test',expectedHead:head,message:'Change',changes:[{path:'src/app.ts',content:'hello'},{path:'old.txt',content:null}]};
test('commits selected files onto expected head and performs non-forced ref update', async () => {
 const calls=[];
 const result=await publishGitHubChanges(input,'test-token',async (url,options)=>{
  const body=options.body && JSON.parse(options.body);calls.push({url,method:options.method,body});
  assert.equal(options.redirect,'error');
  switch(calls.length){case 1:return Response.json({object:{sha:head}});case 2:return Response.json({tree:{sha:tree}});case 3:return Response.json({sha:blob});case 4:return Response.json({sha:nextTree});case 5:return Response.json({sha:commit});case 6:return Response.json({object:{sha:commit}});default:throw Error('unexpected request');}
 });
 assert.deepEqual(result,{sha:commit,tree:nextTree});assert.deepEqual(calls[3].body,{base_tree:tree,tree:[{path:'src/app.ts',mode:'100644',type:'blob',sha:blob},{path:'old.txt',mode:'100644',type:'blob',sha:null}]});
 assert.deepEqual(calls[4].body.parents,[head]);assert.deepEqual(calls[5].body,{sha:commit,force:false});assert.match(calls[5].url,/feature\/test$/);
});
test('stale branch aborts before creating objects; rejected update never retries forced', async()=>{
 let calls=0;await assert.rejects(publishGitHubChanges(input,'x',async()=>{calls++;return Response.json({object:{sha:'f'.repeat(40)}})}),/Branch changed/);assert.equal(calls,1);
 calls=0;await assert.rejects(publishGitHubChanges(input,'x',async()=>{calls++;if(calls===1)return Response.json({object:{sha:head}});if(calls===2)return Response.json({tree:{sha:tree}});if(calls===3)return Response.json({sha:blob});if(calls===4)return Response.json({sha:nextTree});if(calls===5)return Response.json({sha:commit});return new Response('private details',{status:422})}),/HTTP 422/);assert.equal(calls,6);
});
test('rejects traversal, secret names, duplicate paths and oversized input',()=>{
 for(const path of ['../secret','foo/.git/config','.env.local','foo/.dev.vars.prod','foo/cert.key','a\\b'])assert.throws(()=>validateGitHubCommit({...input,changes:[{path,content:'x'}]}));
 assert.throws(()=>validateGitHubCommit({...input,changes:[{path:'x',content:'a'},{path:'x',content:'b'}]}));
 assert.throws(()=>validateGitHubCommit({...input,changes:[{path:'x',content:'x'.repeat(1048577)}]}));
});
test('preserves binary bytes and executable mode using GitHub base64 blobs', async()=>{
 let calls=0; const binary={...input,changes:[{path:'scripts/runner',content:'AAEC/w==',encoding:'base64',mode:'100755'}]};
 await publishGitHubChanges(binary,'x',async (_url, options)=>{
  calls++; const body=options.body && JSON.parse(options.body);
  if(calls===1)return Response.json({object:{sha:head}});
  if(calls===2)return Response.json({tree:{sha:tree}});
  if(calls===3){assert.deepEqual(body,{content:'AAEC/w==',encoding:'base64'});return Response.json({sha:blob});}
  if(calls===4){assert.equal(body.tree[0].mode,'100755');return Response.json({sha:nextTree});}
  if(calls===5)return Response.json({sha:commit});
  return Response.json({object:{sha:commit}});
 });
 for(const changes of [[{path:'x',content:'%%%!',encoding:'base64'}],[{path:'x',content:'x',mode:'120000'}],[{path:'x',content:null,mode:'100755'}]])assert.throws(()=>validateGitHubCommit({...input,changes}));
});
