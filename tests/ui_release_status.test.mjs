import test from 'node:test';
import assert from 'node:assert/strict';
import {releaseStatus} from '../viewer/src/ui/release_status.js';
const identity=letter=>({sourceCommit:letter.repeat(40),contentId:letter.repeat(64),releaseId:letter.repeat(64)});
const a=identity('a'),b=identity('b'),date='2026-12-03T00:00:00Z',nowMs=Date.parse(date)+1000;
const verified={...a,verifiedAt:date};
const attempt={...b,version:1,sequence:2,capturedAt:date,outcome:'failed',
 runUrl:'https://github.com/mcbradd/terrain-tile-demo/actions/runs/123',stages:[{name:'tests',outcome:'failed'}]};
test('viewed pending B cannot borrow verified A or its timing when attempt status is missing',()=>{
 const state=releaseStatus({viewed:b,lastVerified:verified,nowMs});
 assert.equal(state.viewed.state,'unverified');assert.equal(state.lastVerified.releaseId,a.releaseId);
 assert.equal(state.latestAttempt.state,'unavailable');assert.equal(state.latestAttempt.capturedAt,undefined);
 assert.equal(releaseStatus({viewed:a,lastVerified:verified,nowMs}).viewed.state,'verified');
});
test('failed latest is independent of last verified and projects no raw server text',()=>{
 const state=releaseStatus({viewed:a,lastVerified:verified,latest:{...attempt,rawLogs:'<script>bad</script>'},nowMs});
 assert.equal(state.viewed.state,'verified');assert.equal(state.latestAttempt.outcome,'failed');
 assert.equal(state.latestAttempt.rawLogs,undefined);assert.equal(state.latestAttempt.ageMs,1000);
});
test('outage and older responses preserve visibly stale cached status, conflicts are ambiguous',()=>{
 for(const latest of [null,{...attempt,sequence:1}]){
   const state=releaseStatus({viewed:b,latest,cachedLatest:attempt,nowMs});
   assert.equal(state.latestAttempt.state,'cached_stale');assert.equal(state.latestAttempt.sequence,2);
 }
 const ambiguous=releaseStatus({viewed:b,latest:attempt,cachedLatest:{...attempt,outcome:'succeeded',
   stages:[{name:'tests',outcome:'succeeded'}]},nowMs});
 assert.equal(ambiguous.latestAttempt.state,'ambiguous');assert.equal(ambiguous.latestAttempt.outcome,undefined);
});
test('malformed, future and wrong origin records remain unavailable',()=>{
 for(const latest of [{...attempt,version:2},{...attempt,capturedAt:'2026-02-30T00:00:00Z'},
   {...attempt,capturedAt:'2027-01-01T00:00:00Z'},{...attempt,runUrl:'https://evil.example/run'},
   {...attempt,stages:Array(1)},{...attempt,stages:Array(2)},
   {...attempt,outcome:'succeeded'}])assert.equal(releaseStatus({viewed:b,latest,nowMs}).latestAttempt.state,'unavailable');
});
