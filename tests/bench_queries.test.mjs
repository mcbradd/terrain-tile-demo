import test from 'node:test';
import assert from 'node:assert/strict';
import {createQueryCollector} from '../tools/capture/performance/queries.mjs';

function context() {
  const state = {ready:false,disjoint:false,deleted:[]};
  return {state, getExtension:()=>({TIME_ELAPSED_EXT:1,GPU_DISJOINT_EXT:2}),
    createQuery:()=>({}),beginQuery(){},endQuery(){},
    getParameter:()=>state.disjoint, QUERY_RESULT_AVAILABLE:3, QUERY_RESULT:4,
    getQueryParameter:(_q,key)=>key===3?state.ready:2400000,
    deleteQuery:q=>state.deleted.push(q)};
}
test('delayed results retain exact scheduled frame identity',()=>{
  const gl=context(), c=createQueryCollector(gl);
  c.begin('frame-1');c.end();c.begin('frame-2');c.end();
  assert.equal(c.pendingCount,2);
  gl.state.ready=true;c.poll();
  assert.deepEqual(c.records.map(r=>[r.frameId,r.gpuMs,r.gpuStatus]),
    [['frame-1',2.4,'valid'],['frame-2',2.4,'valid']]);
  assert.equal(gl.state.deleted.length,2);
  assert.throws(()=>c.begin('frame-1'));
});
test('disjoint invalidates pending results even before they become available',()=>{
  const gl=context(),c=createQueryCollector(gl);
  c.begin('a');c.end();gl.state.disjoint=true;c.poll();
  assert.equal(c.records[0].gpuStatus,'disjoint');
  assert.equal(c.pendingCount,0);
});
test('overflow and incomplete drain remain explicit scheduled failures',()=>{
  const gl=context(),c=createQueryCollector(gl,{maxPending:1});
  c.begin('a');c.end();c.begin('b');c.end();c.dispose();
  assert.deepEqual(c.records.map(r=>r.gpuStatus),['drain_timeout','queue_full']);
  assert.equal(gl.state.deleted.length,1);
  assert.throws(()=>c.begin('c'));
});
test('unsupported GPU timing retains frame schedule without invented results',()=>{
  const gl=context();gl.getExtension=()=>null;
  const c=createQueryCollector(gl);c.begin('a');c.end();c.dispose();
  assert.equal(c.records[0].gpuStatus,'unsupported');
  assert.equal(c.records[0].gpuMs,undefined);
});

test('a null query result is unavailable instead of zero milliseconds',()=>{
  const gl=context();
  gl.getQueryParameter=(_q,key)=>key===gl.QUERY_RESULT_AVAILABLE?true:null;
  const c=createQueryCollector(gl);
  c.begin('a');c.end();c.poll();
  assert.equal(c.records[0].gpuStatus,'invalid_result');
  assert.equal(c.records[0].gpuMs,undefined);
});

test('an unissued query cannot later appear as a valid result',()=>{
  const gl=context();
  gl.getQuery=()=>null;
  const c=createQueryCollector(gl);
  c.begin('a');c.end();c.poll();
  assert.equal(c.records[0].gpuStatus,'issue_failed');
  assert.equal(c.pendingCount,0);
  assert.equal(gl.state.deleted.length,1);
});
