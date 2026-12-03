import assert from 'node:assert/strict';
import test from 'node:test';
import {captureSession} from '../tools/capture/performance/session.mjs';

function viewerFixture() {
  let listener;
  const viewer = {frameId:0,gpuTimer:null,renderer:{getContext:()=>({getExtension:()=>null})},
    observeFrames(fn) {listener=fn;return ()=>{listener=null;};},
    step() {
      this.frameId++;
      this.gpuTimer?.begin();this.gpuTimer?.end();
      listener?.({frameId:this.frameId,timestampMs:this.frameId*1000/60,mode:'scene'});
    }};
  return viewer;
}
test('captures contiguous forward intervals and preserves unsupported GPU denominator',async()=>{
  const viewer=viewerFixture();
  const pending=captureSession(viewer,{environment:{device:'test fixture'},isForeground:()=>true});
  for(let i=0;i<661;i++)viewer.step();
  const {trace,samples}=await pending;
  assert.equal(trace.frames.length,600);assert.equal(trace.schedule.length,600);
  assert.equal(trace.frames[0].startMs,0);assert.equal(trace.frames[0].frameId,'61');
  assert.equal(trace.frames.at(-1).frameId,'660');
  assert.ok(trace.frames.every(f=>f.gpuStatus==='unsupported'&&f.foreground));
  assert.equal(samples.length,600);assert.equal(viewer.gpuTimer,null);
});
test('abort releases subscription and timer',async()=>{
  const viewer=viewerFixture(),control=new AbortController();
  const pending=captureSession(viewer,{signal:control.signal});
  control.abort(new Error('test abort'));
  await assert.rejects(pending,/test abort/);
  assert.equal(viewer.gpuTimer,null);
});
test('concurrent capture cannot replace an existing timer',()=>{
  const viewer=viewerFixture();viewer.gpuTimer={};
  assert.throws(()=>captureSession(viewer),/occupied timer/);
});
