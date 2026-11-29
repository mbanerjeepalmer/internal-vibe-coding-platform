import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateBinding, validateGitTree, insertGitHubBinding } from '../../src/lib/server/github-binding.ts';
const sha='a'.repeat(40), appId='11111111-1111-4111-8111-111111111111';
const binding={appId,repository:'owner/repo',branch:'feature/test',baseCommit:sha,baseTree:sha,directory:'github-import-22222222-2222-4222-8222-222222222222'};
test('binding insertion is parameterized and never upserts', async()=>{
 let sql, args; const db={prepare(s){sql=s;return{bind(...a){args=a;return{async run(){}}}}}};
 await insertGitHubBinding(db,binding);assert.match(sql,/^INSERT INTO/);assert.doesNotMatch(sql,/ON CONFLICT/i);assert.equal(args[0],appId);assert.equal(args[1],'owner/repo');
});
test('binding rejects unsafe values',()=>{
 validateBinding(binding);for(const change of [{repository:'https://bad'},{branch:'../bad'},{baseCommit:'no'},{directory:'../path'},{appId:'x'}]) assert.throws(()=>validateBinding({...binding,...change}));
});
test('full git tree retains executable, binary blob, symlink and submodule metadata',()=>{
 const result=validateGitTree({sha,truncated:false,tree:[{path:'dir',mode:'040000',type:'tree',sha},{path:'dir/x',mode:'100755',type:'blob',sha,size:10},{path:'link',mode:'120000',type:'blob',sha},{path:'sub',mode:'160000',type:'commit',sha}]},sha);
 assert.deepEqual(result.map(x=>x.mode),['100755','120000','160000']);
});
test('partial trees, invalid paths and unknown entry types fail closed',()=>{
 assert.throws(()=>validateGitTree({sha,truncated:true,tree:[]},sha));
 for(const entry of [{path:'../secret',type:'blob',mode:'100644',sha},{path:'.git/config',type:'blob',mode:'100644',sha},{path:'a',type:'tree',mode:'100644',sha}])assert.throws(()=>validateGitTree({sha,truncated:false,tree:[entry]},sha));
});
