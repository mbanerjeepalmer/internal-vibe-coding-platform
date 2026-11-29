import {test} from 'node:test';
import assert from 'node:assert/strict';
import {planPrototypeMigrations} from '../../src/lib/server/prototype-migration-plan.ts';
const first={name:'0001_create.sql',sql:'CREATE TABLE one(id INTEGER);'};
const second={name:'0002_next.sql',sql:'CREATE TABLE two(id INTEGER);'};
test('plans only new ordered migrations and rejects changed or missing applied history',async()=>{
 const [already]=await planPrototypeMigrations([first],[]);
 const result=await planPrototypeMigrations([first,second],[{name:already.name,sha256:already.sha256}]);
 assert.deepEqual(result.map(x=>x.name),[second.name]);
 await assert.rejects(planPrototypeMigrations([{...first,sql:'DROP TABLE one;'},second],[already]),/history differs/);
 await assert.rejects(planPrototypeMigrations([], [already]),/missing/);
 await assert.rejects(planPrototypeMigrations([second,first],[]),/increasing/);
 await assert.rejects(planPrototypeMigrations([first,{...second,name:'0001_other.sql'}],[]),/increasing/);
 await assert.rejects(planPrototypeMigrations([{name:'../foo.sql',sql:'SELECT 1'}],[]),/Invalid/);
});
