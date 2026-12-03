import assert from 'node:assert/strict';
import test from 'node:test';
import {observeJsHeap,observeTerrainTransfers} from '../viewer/src/streaming_telemetry.js';

class Observer {
  static supportedEntryTypes=['resource'];
  static receiver;
  constructor(callback) { Observer.receiver=this; this.callback=callback; this.pending=[]; }
  observe() {}
  disconnect() { this.closed=true; }
  takeRecords() { return this.pending.splice(0); }
}

const root=new URL('https://fixture.test/project/data/anza/');
const entry=(name,transferSize,startTime=105,responseEnd=150)=>({name,transferSize,startTime,responseEnd});

test('only completed same-origin terrain response bytes in the observation scope count',()=>{
  const controller=new AbortController();
  const read=observeTerrainTransfers(root,controller.signal,{Observer,timeline:{now:()=>100}});
  const monitor=Observer.receiver;
  assert.equal(read(),null);
  monitor.pending.push(
    entry(root.href+'cached.glb',0),
    entry(root.href+'new.glb',13000),
    entry(root.href+'still-loading.glb',150,102,0),
    entry(root.href+'previous-activation.glb',350,99),
    entry('https://fixture.test/project/data/another/chunk.glb',40),
    entry('https://another.test/project/data/anza/chunk.glb',45),
  );
  assert.equal(read(),13000);
  monitor.callback({getEntries:()=>[entry(root.href+'retry.glb',1500)]},monitor);
  assert.equal(read(),14500);
  controller.abort();
  assert.equal(monitor.closed,true);
  assert.equal(read(),null);
});

test('cached responses can be zero; unobserved or dropped resource records are unavailable',()=>{
  const controller=new AbortController();
  const read=observeTerrainTransfers(root,controller.signal,{Observer,timeline:{now:()=>100}});
  const monitor=Observer.receiver;
  monitor.pending.push(entry(root.href+'cached.glb',0));
  assert.equal(read(),0);
  monitor.callback({getEntries:()=>[]},monitor,{droppedEntriesCount:1});
  assert.equal(read(),null);
});

test('JS heap observation is explicitly separate and may be unavailable',()=>{
  assert.deepEqual(observeJsHeap({memory:{usedJSHeapSize:120,totalJSHeapSize:160}}),
    {status:'estimated',scope:'browser JS heap',usedBytes:120,totalBytes:160});
  assert.equal(observeJsHeap({}).status,'unavailable');
  assert.equal(observeJsHeap({memory:{usedJSHeapSize:200,totalJSHeapSize:1}}).status,'unavailable');
});
