import test from 'node:test';
import assert from 'node:assert/strict';
import {ChunkScheduler} from '../viewer/src/streaming.js';
const contentId='a'.repeat(64), sha256='b'.repeat(64);
const context={aoiId:'fixture',contentId};
const descriptor=(generation,chunkId='00')=>({...context,generation,chunkId,lod:2,sha256,inBounds:true});
const tick=()=>new Promise(resolve=>setImmediate(resolve));

test('four request cap includes aborted requests until their loader settles',async()=>{
 const held=[],disposed=[];
 const scheduler=new ChunkScheduler({load:(d,{signal})=>new Promise(resolve=>held.push({d,signal,resolve})),dispose:p=>disposed.push(p)});
 const first=scheduler.begin(context);
 const old=Array.from({length:6},(_,i)=>scheduler.request(descriptor(first.generation,String(i))));
 assert.equal(held.length,4);assert.equal(scheduler.snapshot().queued,2);
 const next=scheduler.begin(context);const fresh=scheduler.request(descriptor(next.generation,'new'));
 assert.equal(held.length,4);assert.ok(held.every(x=>x.signal.aborted));
 assert.equal((await old[4]).status,'canceled');
 held[0].resolve('stale');await tick();assert.deepEqual(disposed,['stale']);assert.equal(held.length,5);
 for(const item of held.slice(1)) item.resolve(item.d.chunkId);
 assert.ok((await Promise.all(old)).every(x=>x.status==='canceled'));
 assert.equal((await fresh).status,'ready');assert.equal(scheduler.snapshot().inflight,0);
});

test('retry budget is two after first failure, permanent errors never retry',async()=>{
 let calls=0;const scheduler=new ChunkScheduler({load:async()=>{calls++;throw Object.assign(new Error('offline'),{retryable:true});},dispose:()=>{}});
 const {generation}=scheduler.begin(context);
 const result=await scheduler.request(descriptor(generation));assert.equal(result.status,'unavailable');assert.equal(calls,3);
 scheduler.load=async()=>{calls++;throw new Error('bad hash');};
 await scheduler.request(descriptor(generation));assert.equal(calls,4);
});

test('pending duplicate coalesces, wrong context rejects and outside source does no IO',async()=>{
 let release,calls=0;const scheduler=new ChunkScheduler({load:()=>{calls++;return new Promise(r=>release=r);},dispose:()=>{}});
 const {generation}=scheduler.begin(context);const d=descriptor(generation);
 const first=scheduler.request(d);assert.equal(scheduler.request(d),first);assert.equal(calls,1);
 assert.throws(()=>scheduler.request({...d,generation:0}),/context/);
 assert.equal((await scheduler.request({...d,chunkId:'outside',inBounds:false})).status,'outside_source');assert.equal(calls,1);
 release('payload');assert.equal((await first).payload,'payload');scheduler.close();assert.throws(()=>scheduler.request(d));
});

test('queued requests follow explicit coverage priority and close disposes late response',async()=>{
 const held=[],disposed=[];const scheduler=new ChunkScheduler({maxInflight:1,load:d=>new Promise(resolve=>held.push({d,resolve})),dispose:p=>disposed.push(p)});
 const {generation}=scheduler.begin(context);
 const running=scheduler.request(descriptor(generation,'first'));
 const low=scheduler.request(descriptor(generation,'fine'),{priority:0});
 const high=scheduler.request(descriptor(generation,'coarse'),{priority:10});
 held[0].resolve('first');await running;await tick();assert.equal(held[1].d.chunkId,'coarse');
 scheduler.close();assert.equal((await low).status,'canceled');held[1].resolve('late');
 assert.equal((await high).status,'canceled');assert.deepEqual(disposed,['late']);
});
