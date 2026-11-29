import {test} from 'node:test';
import assert from 'node:assert/strict';
import {gitHubReviewHash} from '../../src/lib/server/github-review.ts';
test('review approval binds target, heads, content and file mode',async()=>{
 const make=(repo='o/r',branch='a',base='a',head='a',content='YQ==',mode='100644')=>gitHubReviewHash(repo,branch,base,head,[{path:'x',content,mode,encoding:'base64'}]);
 const first=await make();assert.equal(first,await make());
 for(const next of [await make('o/x'),await make('o/r','b'),await make('o/r','a','b'),await make('o/r','a','a','b'),await make('o/r','a','a','a','Yg=='),await make('o/r','a','a','a','YQ==','100755')])assert.notEqual(first,next);
});
