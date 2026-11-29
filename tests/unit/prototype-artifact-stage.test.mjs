import {test} from 'node:test';
import assert from 'node:assert/strict';
import {stagePrototypeArtifact} from '../../src/lib/server/prototype-artifact-stage.ts';

test('stages a detached, immutable artifact with a reproducible digest', async () => {
 const input={entrypoint:'index.js',modules:{'index.js':'export default {}'},assets:{'/index.html':{contentBase64:'aGk=',contentType:'text/html'}}};
 const staged=await stagePrototypeArtifact(input);
 const again=await stagePrototypeArtifact(input);
 assert.match(staged.sha256,/^[a-f0-9]{64}$/);
 assert.equal(staged.sha256,again.sha256);
 input.modules['index.js']='changed';
 input.assets['/index.html'].contentBase64='eA==';
 assert.equal(staged.artifact.modules['index.js'],'export default {}');
 assert.equal(staged.assets['/index.html'].contentBase64,'aGk=');
 assert.ok(Object.isFrozen(staged.artifact.modules));
 assert.ok(Object.isFrozen(staged.assets['/index.html']));
 assert.notEqual((await stagePrototypeArtifact(input)).sha256,staged.sha256);
});

test('rejects unsafe names and supports the single-module compatibility input', async () => {
 const staged=await stagePrototypeArtifact({moduleSource:'export default {}'});
 assert.equal(staged.artifact.entrypoint,'worker.js');
 await assert.rejects(stagePrototypeArtifact({entrypoint:'../index.js',modules:{'../index.js':'x'}}));
 await assert.rejects(stagePrototypeArtifact({moduleSource:'x',assets:{'/../secret':{contentBase64:'eA==',contentType:'text/plain'}}}));
});
