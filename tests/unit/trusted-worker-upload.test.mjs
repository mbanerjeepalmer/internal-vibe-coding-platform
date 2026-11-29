import { test } from 'node:test';
import assert from 'node:assert/strict';
import { prototypeD1ForApp, prototypeDeploymentAccess, uploadPrototypeWorker, validateWorkerArtifact } from '../../src/lib/server/trusted-worker-upload.ts';

const id = '11111111-1111-4111-8111-111111111111';
const creds = { accountId: 'a'.repeat(32), apiToken: 'example-token' };

test('uploads only a fixed target and data, with credentials only in the request header', async () => {
	let called = false;
	await uploadPrototypeWorker(id, 'export default {fetch(){ return new Response("ok") }}', creds, async (url, init) => {
		called = true;
		assert.equal(url, `https://api.cloudflare.com/client/v4/accounts/${creds.accountId}/workers/scripts/vibe-prototype-${id}`);
		assert.equal(init.method, 'PUT');
		assert.equal(init.redirect, 'error');
		assert.equal(init.headers.Authorization, `Bearer ${creds.apiToken}`);
		assert.equal(JSON.parse(init.body.get('metadata')).main_module, 'worker.js');
		assert.equal(init.body.get('worker.js').type, 'application/javascript+module');
		assert.equal((await init.body.get('worker.js').text()).includes(creds.apiToken), false);
		return Response.json({ success: true });
	});
	assert.equal(called, true);
});

test('rejects invalid targets and never includes provider error contents', async () => {
	await assert.rejects(uploadPrototypeWorker('../production', 'code', creds), /Invalid app ID/);
	await assert.rejects(uploadPrototypeWorker(id, 'code', creds, async () => new Response('sensitive provider details', { status: 403 })), (error) => {
		assert.equal(error.message, 'Cloudflare Worker upload failed (HTTP 403).');
		return true;
	});
	await assert.rejects(uploadPrototypeWorker(id, '', creds), /Invalid module/);
});


test('prototype upload is opt-in and restricted to head chefs', () => {
	assert.equal(prototypeDeploymentAccess('chef', 'true'), 403);
	assert.equal(prototypeDeploymentAccess('chef'), 403);
	assert.equal(prototypeDeploymentAccess('head_chef'), 503);
	assert.equal(prototypeDeploymentAccess('head_chef', 'false'), 503);
	assert.equal(prototypeDeploymentAccess('head_chef', 'true'), null);
});


test('validates and uploads a bounded multi-module artifact', async () => {
 const artifact = { entrypoint: 'index.js', modules: { 'index.js': 'import x from "./lib/a.js"; export default x;', 'lib/a.js': 'export default {}' } };
 await uploadPrototypeWorker(id, artifact, creds, async (_url, init) => {
   assert.equal(JSON.parse(init.body.get('metadata')).main_module, 'index.js');
   assert.equal(await init.body.get('lib/a.js').text(), 'export default {}');
   return Response.json({success: true});
 });
 assert.throws(() => validateWorkerArtifact({entrypoint:'index.js', modules: {'../index.js':'x'}}));
 assert.throws(() => validateWorkerArtifact({entrypoint:'missing.js', modules: {'index.js':'x'}}));
 assert.throws(() => validateWorkerArtifact({entrypoint:'index.js', modules: {'index.js':'x'.repeat(1000001)}}));
});

test('uploads static assets with an upload-session JWT before the fixed worker', async () => {
 const calls=[];
 const assets={'/index.html':{contentBase64:'PGgxPkhlbGxvPC9oMT4=',contentType:'text/html; charset=utf-8'}};
 await uploadPrototypeWorker(id, 'export default {}', creds, async (url,init) => {
  calls.push({url,init});
  if (url.endsWith('assets-upload-session')) {
   const manifest=JSON.parse(init.body).manifest;
   assert.equal(manifest['/index.html'].size,14);
   assert.match(manifest['/index.html'].hash,/^[0-9a-f]{32}$/);
   return Response.json({success:true,result:{jwt:'upload-token',buckets:[[manifest['/index.html'].hash]]}});
  }
  if (url.endsWith('assets/upload?base64=true')) {
   assert.equal(init.headers.Authorization,'Bearer upload-token');
   assert.equal([...init.body.values()][0].type,'text/html; charset=utf-8');
   return Response.json({success:true,result:{jwt:'completion-token'}});
  }
  const metadata=JSON.parse(init.body.get('metadata'));
  assert.equal(metadata.assets.jwt,'completion-token');
  assert.deepEqual(metadata.bindings,[{name:'ASSETS',type:'assets'}]);
  return Response.json({success:true});
 },assets);
 assert.equal(calls.length,3);
 assert.equal(calls[0].init.headers.Authorization,`Bearer ${creds.apiToken}`);
});

test('rejects unsafe asset paths and unknown upload hashes without publishing', async () => {
 let called=false;
 await assert.rejects(uploadPrototypeWorker(id,'code',creds,async()=>{called=true;return Response.json({success:true});},{'/../.env':{contentBase64:'YQ==',contentType:'text/plain'}}),/Invalid asset/);
 assert.equal(called,false);
 await assert.rejects(uploadPrototypeWorker(id,'code',creds,async()=>Response.json({success:true,result:{jwt:'token',buckets:[['unknown']]}}),{'/index.html':{contentBase64:'YQ==',contentType:'text/html'}}),/Invalid asset bucket/);
});


test('only admin-configured app database can be attached to a prototype', async () => {
 const db='22222222-2222-4222-8222-222222222222';
 const other='33333333-3333-4333-8333-333333333333';
 assert.equal(prototypeD1ForApp(id, JSON.stringify({[id]:db})),db);
 assert.equal(prototypeD1ForApp(other, JSON.stringify({[id]:db})),undefined);
 assert.throws(()=>prototypeD1ForApp(id, JSON.stringify({[id]:db,[other]:db})),/Duplicate/);
 assert.throws(()=>prototypeD1ForApp(id,'[]'),/Invalid/);
 await uploadPrototypeWorker(id,'code',creds, async (_url,init)=>{
  assert.deepEqual(JSON.parse(init.body.get('metadata')).bindings,[{name:'DB',type:'d1',database_id:db}]);
  return Response.json({success:true});
 },undefined,db);
 await assert.rejects(uploadPrototypeWorker(id,'code',creds, async ()=>{ throw Error('must not call'); },undefined,'../../other'),/Invalid trusted D1/);
});
