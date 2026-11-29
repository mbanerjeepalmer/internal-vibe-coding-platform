import {test} from 'node:test';
import assert from 'node:assert/strict';
import {diffGitTrees} from '../../src/lib/server/github-diff.ts';
const a='a'.repeat(40), b='b'.repeat(40);
test('reports content, executable-bit, additions and deletions deterministically',()=>{
 const before=[{path:'old',mode:'100644',type:'blob',sha:a},{path:'changed',mode:'100644',type:'blob',sha:a},{path:'exec',mode:'100644',type:'blob',sha:a}];
 const after=[{path:'new',mode:'100644',sha:a},{path:'changed',mode:'100644',sha:b},{path:'exec',mode:'100755',sha:a}];
 assert.deepEqual(diffGitTrees(before,after).map(x=>[x.path,x.kind]),[['changed','modified'],['exec','modified'],['new','added'],['old','deleted']]);
});
test('refuses unknown modes, symlinks, unsafe paths, malformed hashes and duplicates',()=>{
 for(const entry of [{path:'x',mode:'120000',type:'blob',sha:a},{path:'x',mode:'160000',type:'commit',sha:a},{path:'.env',mode:'100644',type:'blob',sha:a},{path:'x',mode:'100644',type:'blob',sha:'bad'}]) assert.throws(()=>diffGitTrees([entry],[]));
 assert.throws(()=>diffGitTrees([],[{path:'x',mode:'100644',sha:a},{path:'x',mode:'100644',sha:a}]));
});
