import assert from 'node:assert/strict';
import test from 'node:test';
import {captureSession, referenceWatchdogMs} from '../tools/capture/performance/session.mjs';

test('reference watchdog includes declared warmup, short/sustained sample and sixty seconds',()=>{
  assert.equal(referenceWatchdogMs(0),71_000);
  assert.equal(referenceWatchdogMs(300_000),361_000);
});

function viewerFixture() {
  let listener;
  const viewer = {frameId:0,gpuTimer:null,renderer:{getContext:()=>({getExtension:()=>null})},
    observeFrames(fn) {listener=fn;return ()=>{listener=null;};},
    step({notify = true, sample = {}} = {}) {
      this.frameId++;
      this.gpuTimer?.begin();this.gpuTimer?.end();
      if (notify) listener?.({frameId:this.frameId,timestampMs:this.frameId*1000/60,mode:'scene', ...sample});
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

test('a lost renderer frame rejects and preserves the captured prefix', async () => {
  const viewer = viewerFixture();
  const pending = captureSession(viewer, {isForeground: () => true,timeoutMs:100});
  for (let i = 0; i < 65; i++) viewer.step();
  viewer.step({notify:false});
  viewer.step();
  await assert.rejects(pending, error => error.code === 'frame_gap' &&
    error.capture.trace.frames.length === 4 && error.capture.terminalSample.frameId === 67);
  assert.equal(viewer.gpuTimer, null);
});

test('the measured frame must retain the selected surface and drawing buffer', async () => {
  const viewer = viewerFixture();
  const drawingBuffer = {width:1920,height:1080,dpr:1};
  const context = {aoi:'aoi',profile:'desktop',generation:3,coverage:'settled'};
  const expected = {context,activeSurfaceId:'surface-a',drawingBuffer};
  const pending = captureSession(viewer, {expected,isForeground: () => true,timeoutMs:100});
  for (let i = 0; i < 65; i++) viewer.step({sample:expected});
  viewer.step({sample:{...expected,activeSurfaceId:'surface-b',drawingBuffer:{width:1600,height:885,dpr:1}}});
  await assert.rejects(pending, error => error.code === 'frame_context_changed' &&
    error.capture.terminalSample.activeSurfaceId === 'surface-b');
  assert.equal(viewer.gpuTimer, null);
});

test('visibility transitions invalidate a crossing interval even if both frame endpoints are visible', async () => {
  const viewer = viewerFixture();
  const visibilityTarget = new EventTarget();
  const pending = captureSession(viewer, {visibilityTarget,isForeground:()=>true});
  for (let i = 0; i < 63; i++) viewer.step();
  visibilityTarget.dispatchEvent(new Event('visibilitychange'));
  visibilityTarget.dispatchEvent(new Event('visibilitychange'));
  for (let i = 63; i < 661; i++) viewer.step();
  const {trace,samples} = await pending;
  assert.equal(samples.find(sample=>sample.frameId===63).foreground,true);
  assert.equal(samples.find(sample=>sample.frameId===64).foreground,true);
  assert.deepEqual(trace.frames.filter(frame=>!frame.foreground).map(frame=>frame.frameId),['63']);
});

test('observer errors preserve the captured prefix and release the timer', async () => {
  const viewer = viewerFixture();
  const pending = captureSession(viewer, {isForeground:()=>true,timeoutMs:100});
  for (let i = 0; i < 65; i++) viewer.step();
  viewer.step({sample:{uncloneable:()=>{}}});
  await assert.rejects(pending,error=>error.code==='frame_observation_failed' &&
    error.capture.trace.frames.length===4 && error.capture.queryRecords.length===66);
  assert.equal(viewer.gpuTimer,null);
});

test('GPU drain failures retain the measured frames and release the pending query', async () => {
  const viewer=viewerFixture();
  let draining=false,deleted=0;
  const observe=viewer.observeFrames;
  viewer.observeFrames=listener=>observe(sample=>{
    draining=sample.frameId===661;
    listener(sample);
  });
  viewer.renderer.getContext=()=>({
    getExtension:()=>({TIME_ELAPSED_EXT:1,GPU_DISJOINT_EXT:2}),
    getParameter:()=>{
      if(draining)throw new Error('driver unavailable');
      return false;
    },
    QUERY_RESULT_AVAILABLE:3,QUERY_RESULT:4,
    createQuery:()=>({}),beginQuery(){},endQuery(){},deleteQuery(){deleted++;},
    getQueryParameter:(_query,key)=>key===3?true:2400000,
  });
  const pending=captureSession(viewer,{isForeground:()=>true,timeoutMs:100});
  for(let i=0;i<661;i++)viewer.step();
  await assert.rejects(pending,error=>error.code==='gpu_query_drain_failed' &&
    error.capture.trace.frames.length===600 && error.capture.queryRecords.at(-1).gpuStatus==='capture_aborted');
  assert.equal(viewer.gpuTimer,null);
  assert.equal(deleted,661);
});
