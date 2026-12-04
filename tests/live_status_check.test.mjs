import assert from 'node:assert/strict';
import {test} from 'node:test';
import {readLivePointers,validateLivePointers} from '../tools/release/live_status_check.mjs';

const B = {contentId:'b'.repeat(64),releaseId:'c'.repeat(64),sourceCommit:'d'.repeat(40),candidateSha256:'e'.repeat(64)};
const A = {contentId:'1'.repeat(64),releaseId:'2'.repeat(64),sourceCommit:'3'.repeat(40),candidateSha256:'4'.repeat(64),
  verifiedAt:'2026-12-02T00:00:00Z'};
const bound = (id,generation,transition,verified,extra={}) => ({
  witness:{...id,deploymentGeneration:generation,deploymentTransition:transition,deploymentCommit:'5'.repeat(40)},
  status:{version:1,generation,active:{...id,transition,deploymentCommit:'5'.repeat(40),...extra},verified},
});

test('actual viewed, verified and predecessor identities stay distinct through each observed generation',()=>{
  const first = bound(B,1,'pending',null,{predecessor:null});
  assert.equal(validateLivePointers(first.status,null,first.witness).verifiedReleaseId,null);
  const pending = bound(B,7,'pending',A,{predecessor:A});
  const evidence = validateLivePointers(pending.status,A,pending.witness);
  assert.equal(evidence.releaseId,B.releaseId);
  assert.equal(evidence.verifiedReleaseId,A.releaseId);
  assert.equal(evidence.verifiedAt,A.verifiedAt);
  const verified = {...B,verifiedAt:'2026-12-02T00:00:03Z'};
  const published = bound(B,7,'verified',verified);
  assert.equal(validateLivePointers(published.status,verified,published.witness).verifiedReleaseId,B.releaseId);
  const restoring = bound(A,8,'restoring',A,{failedToken:[B.releaseId,7]});
  assert.equal(validateLivePointers(restoring.status,A,restoring.witness).deploymentTransition,'restoring');
  assert.notEqual(restoring.witness.deploymentGeneration,pending.witness.deploymentGeneration);
});

test('stale generation, divergent pointer and pending self-verification fail closed',()=>{
  const p = bound(B,7,'pending',A,{predecessor:A});
  assert.throws(()=>validateLivePointers(p.status,A,{...p.witness,deploymentGeneration:8}));
  assert.throws(()=>validateLivePointers(p.status,{...A,verifiedAt:'2026-12-02T00:00:03Z'},p.witness));
  const malformed = {...B,verifiedAt:A.verifiedAt};
  const own = bound(B,7,'pending',malformed,{predecessor:malformed});
  assert.throws(()=>validateLivePointers(own.status,malformed,own.witness),/own verified predecessor/);
});

test('a missing verified endpoint is admitted only for the first pending deployment',async()=>{
  const first = bound(B,1,'pending',null,{predecessor:null});
  const following = bound(B,2,'pending',A,{predecessor:A});
  const response = body => ({status:()=>200,json:async()=>body});
  const missing = {status:()=>404,json:async()=>{throw new Error('A 404 body is not a pointer');}};
  assert.equal((await readLivePointers(response(first.status),missing,first.witness)).verifiedReleaseId,null);
  await assert.rejects(readLivePointers(response(following.status),missing,following.witness));
  await assert.rejects(readLivePointers(response(first.status),{...missing,status:()=>503},first.witness));
  await assert.rejects(readLivePointers(response(first.status),missing,{...first.witness,deploymentGeneration:2}));
  assert.equal((await readLivePointers(response(following.status),response(A),following.witness)).verifiedReleaseId,A.releaseId);
});
