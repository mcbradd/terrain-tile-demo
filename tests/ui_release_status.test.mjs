import test from 'node:test';
import assert from 'node:assert/strict';
import {releaseStatus} from '../viewer/src/ui/release_status.js';
import {createReleaseTransport,projectDeployment} from '../viewer/src/ui/evidence/release-transport.js';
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

test('selected state needs the same candidate and a fresh verified pointer',()=>{
  const selected = {...a,candidateSha256:'c'.repeat(64)};
  const pointer = {...selected,verifiedAt:date};
  const active = {...selected,deploymentCommit:'b'.repeat(40),transition:'verified',attemptSequence:2};
  const deployment = {version:1,generation:2,active,verified:pointer};
  assert.equal(projectDeployment(deployment,a,pointer).state,'verified');
  assert.equal(projectDeployment(deployment,a,null),null);
  assert.equal(projectDeployment(deployment,b,pointer),null);
  assert.equal(projectDeployment(deployment,a,{...pointer,candidateSha256:'d'.repeat(64)}),null);
  assert.equal(projectDeployment({...deployment,generation:0},a,pointer),null);
});

test('status outages keep cached results scoped to their origin and project path',async ()=>{
  const records = new Map();
  const storage = {getItem:key=>records.get(key),setItem:(key,value)=>records.set(key,value)};
  let live = true;
  const paths = [];
  const options = {clock:()=>nowMs,storage,fetchImpl:async (url,request)=>{
    paths.push([url.pathname,request.cache]);
    const body = live && (url.pathname.endsWith('status/attempt.json') ? attempt :
      url.pathname.endsWith('status/verified-release.json') ? {...verified,candidateSha256:'c'.repeat(64)} : null);
    return body ? Response.json(body) : new Response('',{status:503});
  }};
  const read = async url => releaseStatus(await createReleaseTransport(url,options).loadRelease({
    signal:new AbortController().signal,
  }));
  const project = 'https://example.com/project/';
  const first = await read(project);
  assert.equal(first.viewed,null);
  assert.equal(first.latestAttempt.state,'current');
  assert.equal(first.lastVerified.cached,false);
  assert.ok(paths.some(([path,cache])=>path==='/project/status/deployed.json' && cache==='no-store'));
  live = false;
  const cached = await read(project);
  assert.equal(cached.latestAttempt.state,'cached_stale');
  assert.equal(cached.latestAttempt.capturedAt,date);
  assert.equal(cached.lastVerified.cached,true);
  for (const other of ['https://example.com/another/','https://another.com/project/']) {
    const state = await read(other);
    assert.equal(state.latestAttempt.state,'unavailable');
    assert.equal(state.lastVerified,null);
  }
});
