import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {EventEmitter} from 'node:events';
import {bindCaptureBrowser,captureRuntimePrerequisites,validateBinding,verifyServedRuntime} from '../tools/capture/performance/content_binding.mjs';
const fixture=JSON.parse(await readFile(new URL('./fixtures/evidence/v1/contract.json',import.meta.url)));
const checker='a'.repeat(64);
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
test('capture binds all served runtime bytes to the independent manifest',async()=>{
  const binding=validateBinding(fixture.content,fixture.content.content_id,checker);
  const fetchBytes=async url=>Buffer.from(url.pathname.endsWith('content-manifest.json')?
    JSON.stringify(fixture.content):fixture.runtime[url.pathname.slice('/demo/'.length)]);
  const result=await verifyServedRuntime('https://example.test/demo/',binding,fetchBytes);
  assert.equal(result.verifiedRuntimeFiles,binding.runtime.length);
  await assert.rejects(verifyServedRuntime('https://example.test/demo/',binding,
    async(url,limit)=>url.pathname.endsWith('content-manifest.json')?fetchBytes(url,limit):Buffer.from('tampered')),/changed/);
});
test('capture rejects mismatched content and checker identities',()=>{
  assert.throws(()=>validateBinding(fixture.content,'0'.repeat(64),checker),/binding/);
  assert.throws(()=>validateBinding(fixture.content,fixture.content.content_id,'not-a-digest'),/binding/);
});

test('content-equivalent but byte-different served detached manifest fails',async()=>{
  const original=Buffer.from(JSON.stringify(fixture.content));
  const binding=validateBinding(fixture.content,fixture.content.content_id,checker,hash(original));
  const fetchBytes=async(url)=>Buffer.from(url.pathname.endsWith('content-manifest.json')?
    JSON.stringify(fixture.content,null,2):fixture.runtime[url.pathname.slice('/demo/'.length)]);
  await assert.rejects(verifyServedRuntime('https://example.test/demo/',binding,fetchBytes),/detached content manifest changed/);
});

test('browser binding hashes bodies received before the timed run and observes late requests without hashing',async()=>{
  const aoi='anza_borrego_01',base='https://example.test/demo/',paths=captureRuntimePrerequisites(aoi);
  const binding={contentManifestSha256:checker,runtime:paths.map(path=>({path,sha256:hash(path)}))};
  const page=new EventEmitter();page.waitForLoadState=async()=>{};
  function deliver(path,body){
    const url=()=>base+(path==='index.html'?'?aoi='+aoi:path);
    const request={url};
    page.emit('request',request);
    page.emit('response',{request:()=>request,url,status:()=>200,body});
    page.emit('requestfinished',request);
  }
  const wrong=bindCaptureBrowser(page,base,binding);
  for(const path of paths)deliver(path,async()=>Buffer.from(path==='app.js'?'other browser content':path));
  await assert.rejects(wrong.beginTiming(aoi),/response differs from freeze: app.js/);
  wrong.dispose();
  const right=bindCaptureBrowser(page,base,binding);
  for(const path of paths)deliver(path,async()=>Buffer.from(path));
  await right.beginTiming(aoi);
  let read=false;
  deliver('app.js',async()=>{read=true;return Buffer.from('post-warmup request')});
  assert.deepEqual(right.endTiming(),{files:Object.fromEntries(binding.runtime.map(row=>[row.path,row.sha256])),duringTimingRequests:1});
  assert.equal(read,false);
  right.dispose();
});

test('late preparation requests drain before the capture boundary',async()=>{
  const aoi='anza_borrego_01',base='https://example.test/demo/',paths=captureRuntimePrerequisites(aoi);
  const extra='data/'+aoi+'/layer_track.f32.bin';
  const binding={contentManifestSha256:checker,runtime:[...paths,extra].map(path=>({path,sha256:hash(path)}))};
  const page=new EventEmitter();
  const observer=bindCaptureBrowser(page,base,binding);
  function start(path){
    const url=()=>base+path;
    const request={url};
    page.emit('request',request);
    page.emit('response',{request:()=>request,url,status:()=>200,body:async()=>Buffer.from(path)});
    return request;
  }
  for(const path of paths)page.emit('requestfinished',start(path));
  const ready=observer.beginTiming(aoi);
  await new Promise(resolve=>setTimeout(resolve,40));
  const request=start(extra);
  await new Promise(resolve=>setTimeout(resolve,40));
  page.emit('requestfinished',request);
  await ready;
  const result=observer.endTiming();
  assert.equal(result.files[extra],hash(extra));
  assert.equal(result.duringTimingRequests,0);
  observer.dispose();
});
