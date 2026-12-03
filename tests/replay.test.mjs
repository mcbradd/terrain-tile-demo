import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {parseReplay, replaceReplay, replayAt, utcMillis, advanceReplayClock, MAX_REPLAY_BYTES} from '../viewer/src/replay.js';
const context = {aoiId:'anza_borrego_01', crs:'EPSG:32611', verticalDatum:'NAVD88', bounds:{x:[0,100],y:[-10,100],z:[0,100]}};
const event = (sequence, second = sequence) => ({sourceId:'demo', sequence, entityId:'van',
  timestamp:`2026-12-03T00:00:${String(second).padStart(2,'0')}Z`, payload:{x:sequence,y:0,z:0,label:'<b>literal text</b>'}});
const document = events => ({version:1,aoiId:context.aoiId,crs:context.crs,verticalDatum:context.verticalDatum,units:'m',events});
const parse = events => parseReplay(JSON.stringify(document(events)),context);

test('published C06 fixture is consumable without a renderer or generated terrain',()=>{
 const fixture=JSON.parse(readFileSync(new URL('./fixtures/scene_state/v1/contract.json',import.meta.url)));
 const data=parseReplay(JSON.stringify(fixture.replay),fixture.context);
 assert.equal(data.events[1].late,true);
 assert.equal(replayAt(data,utcMillis('2026-12-03T00:00:33Z'))[0].freshness,'stale');
});

test('unavailable terrain context rejects even an empty replacement atomically',()=>{
 const prior=parse([event(0)]);
 for(const bad of [undefined,{}, {...context,crs:undefined}, {...context,bounds:{}},
   {...context,bounds:{...context.bounds,x:Array(2)}}]) {
   const result=replaceReplay(prior,JSON.stringify(document([])),bad);
   assert.equal(result.dataset,prior);assert.match(result.error.field,/context/);
 }
});
test('duplicates are idempotent, conflicts reject and late arrival cannot overwrite newer state',()=>{
 const data=parse([event(2),event(1),event(2)]); assert.equal(data.events.length,2);assert.equal(data.events[1].late,true);
 assert.equal(replayAt(data,utcMillis(event(3).timestamp))[0].sequence,2);
 assert.throws(()=>parse([event(1),{...event(1),payload:{x:9,y:0,z:0}}]),/conflicting duplicate/);
});
test('stale threshold uses simulated time, seek and paused clock are deterministic',()=>{
 const data=parse([event(0)]); const start=utcMillis(event(0).timestamp);
 assert.equal(replayAt(data,start+30000)[0].freshness,'current');
 assert.equal(replayAt(data,start+30001)[0].freshness,'stale');
 assert.deepEqual(replayAt(data,start-1),[]);
 assert.equal(advanceReplayClock({timeMs:start,speed:2,playing:false},1000).timeMs,start);
 assert.equal(advanceReplayClock({timeMs:start,speed:2,playing:true},1000).timeMs,start+2000);
});
test('invalid import preserves exact previous dataset and reports offending field',()=>{
 const prior=parse([event(0)]); const wrong=document([event(1)]);wrong.aoiId='wrong';
 const result=replaceReplay(prior,JSON.stringify(wrong),context);
 assert.equal(result.dataset,prior);assert.equal(result.error.field,'aoiId');
 for(const row of [{...event(1),payload:{x:101,y:0,z:0}},{...event(1),sequence:-1}]) assert.throws(()=>parse([row]));
 assert.throws(()=>parse([event(1,2),event(2,1)]),/regresses/);
});
test('UTC calendar normalization, missing units, nonfinite and byte/event bounds reject',()=>{
 for(const date of ['2026-02-30T00:00:00Z','2026-01-01T24:00:00Z','2026-01-01T00:00:00+00:00']) assert.throws(()=>utcMillis(date));
 const missing=document([]);delete missing.units;assert.throws(()=>parseReplay(JSON.stringify(missing),context),/units/);
 assert.throws(()=>parse([{...event(1),payload:{x:Infinity,y:0,z:0}}]));
 assert.throws(()=>parseReplay(' '.repeat(MAX_REPLAY_BYTES+1),context),/1 MiB/);
 const text=JSON.stringify(document([])); assert.equal(parseReplay(text+' '.repeat(MAX_REPLAY_BYTES-text.length),context).events.length,0);
 // The byte cap independently limits verbose valid events before count is reached.
 assert.throws(()=>parse(Array(10000).fill(event(0))),/1 MiB/);
 assert.throws(()=>parse(Array(10001).fill(null)),/10000/);
});
