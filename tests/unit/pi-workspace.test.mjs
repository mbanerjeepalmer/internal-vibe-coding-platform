import test from 'node:test';
import assert from 'node:assert/strict';
import { preparePiWorkspace } from '../../src/lib/server/pi/workspace.js';

test('restores before startup and forwards app settings', async () => {
  const calls=[]; const source=new Uint8Array([1,2]);
  const workspace={ needsProvisioning:async()=>true, provision:async v=>calls.push(['provision',v]), start:async v=>calls.push(['start',v]) };
  await preparePiWorkspace(workspace,{restoreSnapshot:async()=>source,kitchenGuidance:'rules',kitchenSkills:[]});
  assert.deepEqual(calls,[['provision',source],['start',{kitchenGuidance:'rules',kitchenSkills:[],environment:undefined}]]);
});
test('failed snapshot read never starts or overwrites workspace', async () => {
  let touched=false;
  const workspace={needsProvisioning:async()=>true,provision:async()=>{touched=true},start:async()=>{touched=true}};
  await assert.rejects(preparePiWorkspace(workspace,{restoreSnapshot:async()=>{throw new Error('unavailable')}}));
  assert.equal(touched,false);
});
test('existing workspace is started without restoring snapshot', async () => {
  let started=false;
  await preparePiWorkspace({needsProvisioning:async()=>false,provision:async()=>assert.fail('unexpected provision'),start:async()=>{started=true}},{restoreSnapshot:async()=>assert.fail('unexpected read')});
  assert.equal(started,true);
});
