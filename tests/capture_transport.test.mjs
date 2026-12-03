import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import test from 'node:test';
import {chromium} from 'playwright';
import {observeCaptureLifecycle,readCaptureOutcome} from '../tools/capture/performance/capture_transport.mjs';

function outcomeFixture(count) {
  const mode = {aoi:'anza_borrego_01',profile:'integrated_laptop',generation:4,coverage:'settled'};
  const buffer = {width:1600,height:889,dpr:1};
  const surface = 'a'.repeat(64);
  const common = {
    mode:'scene',activeSurfaceId:surface,context:mode,viewport:{width:1920,height:1080,dpr:1},
    scene:{draws:8,triangles:87934},whole:{draws:10,triangles:87936},
    effective:{contours:true,entities:true,lighting:'opaque',backdrop:'studio'},
    drawingBuffer:buffer,
    camera:{position:[-1.088,1.03,0.61],target:[0,0,0],quaternion:[0.1,0.2,0.3,0.5]},
    resources:{
      textures:Array.from({length:26},(_,index)=>({
        id:'material-resource-'+index,format:'rgba8',width:1024,height:1024,layers:1,mips:11,samples:1,bytes:5592404,
        scope:'content',allocation:'texture',
      })),
      geometries:Array.from({length:15},(_,index)=>({
        id:'terrain-accessor-'+index,vertexBytes:131072,indexBytes:262144,normalBytes:131072,
        scope:'content',allocation:'geometry',
      })),
    },
    foreground:true,visibilityEpoch:0,
  };
  const frames=[],schedule=[],samples=[],queryRecords=[];
  for (let step=0;step<count;step++) {
    const frameId=String(6000+step);
    const queryId='gpu:'+frameId;
    const timestampMs=step*1000/60;
    frames.push({frameId,queryId,startMs:timestampMs,intervalMs:1000/60,foreground:true,gpuMs:.842,gpuStatus:'ok'});
    schedule.push({frameId,queryId});
    samples.push({...structuredClone(common),frameId:Number(frameId),timestampMs,cpuSubmissionMs:.73});
    queryRecords.push({frameId,queryId,gpuMs:.842,gpuStatus:'ok'});
  }
  queryRecords.push({frameId:String(6000+count),queryId:'gpu:'+String(6000+count),gpuStatus:'disjoint'});
  return {capture:{
    trace:{environment:{renderer:'Synthetic transport fixture',browser:'Chromium'},warmupFrames:60,frames,schedule},
    samples,expected:{context:mode,activeSurfaceId:surface,drawingBuffer:buffer},
    terminalSample:{...common,frameId:6000+count,timestampMs:count*1000/60},
    seenFrames:count+61,queryRecords,
  },jsHeap:{before:{state:'unavailable'},after:{state:'unavailable'}}};
}

function digest(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

test('retained handle transports the full 18,000-frame nested sustained result losslessly', {timeout:90_000}, async t=>{
  const browser=await chromium.launch({headless:true});
  t.after(()=>browser.close());
  const page=await browser.newPage();
  const count=18_000;
  const handle=await page.evaluateHandle(outcomeFixture,count);
  let actual;
  try {
    actual=await readCaptureOutcome(handle);
  } finally {
    await handle.dispose();
  }
  const expected=outcomeFixture(count);
  assert.ok(Buffer.byteLength(JSON.stringify(expected.capture.samples[0]))*count > 80*1024*1024);
  assert.equal(actual.capture.samples.length,count);
  assert.equal(actual.capture.queryRecords.length,count+1);
  assert.equal(actual.capture.queryRecords.at(-1).gpuStatus,'disjoint');
  assert.equal(digest(actual),digest(expected));
});

test('a failed capture without rows remains unavailable and navigation is distinguishable from transfer', {timeout:25_000}, async t=>{
  const browser=await chromium.launch({headless:true});
  t.after(()=>browser.close());
  const page=await browser.newPage();
  const lifecycle=observeCaptureLifecycle(browser,page,()=> 'capture');
  const failure={error:{code:'watchdog_expired',message:'No rendered frames'},jsHeap:{before:null,after:null}};
  const handle=await page.evaluateHandle(value=>value,failure);
  try {
    assert.deepEqual(await readCaptureOutcome(handle),failure);
  } finally {
    await handle.dispose();
  }
  let entered;
  const waiting=new Promise(resolve=>{entered=resolve;});
  await page.exposeFunction('fixtureEntered',entered);
  const abandoned=page.evaluateHandle(async()=>{
    await globalThis.fixtureEntered();
    return new Promise(()=>{});
  });
  const rejected=assert.rejects(abandoned,/execution context was destroyed/i);
  await waiting;
  await page.goto('data:text/plain,forced-context-replacement');
  await rejected;
  const audit=lifecycle();
  assert.equal(audit.omitted,0);
  assert.deepEqual(audit.events.map(event=>[event.event,event.phase]),[['main-frame-navigated','capture']]);
});
