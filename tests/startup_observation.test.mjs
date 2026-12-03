import assert from 'node:assert/strict';
import test from 'node:test';
import {createHash} from 'node:crypto';
import {STARTUP_NETWORK,checkStartupCase,prePresentationBytes,requiredStartupFiles} from '../tools/release/startup_observation.mjs';

const digest = 'a'.repeat(64);
const aoi = 'anza_borrego_01';
const block = 'startup.glb';
const chunks = Array.from({length:16},(_,index) => ({id:'c'+Math.floor(index/4)+'_'+index%4,k:3,
  sha256:digest,edge_sha256:Array(4).fill(digest)}));
const descriptor = {aoi,batches:[{file:block,chunks}],textures:[{file:'startup_height.rg8.bin',sha256:digest}]};
const frameId = 2;
const projection = {aoi,profile:'workstation',generation:1,coverage:'refining',chunks,textures:[digest]};
const surfaceId = createHash('sha256').update(JSON.stringify(projection)).digest('hex');
const paths = requiredStartupFiles(aoi,descriptor);
const files = Object.fromEntries(paths.map(path => [path,digest]));
const controls = {canvasFocus:true,fitEnabled:true,contextEnabled:true};

function capture() {
  const row = {
    aoi,profile:'workstation',capturedUtc:'2026-12-02T01:02:03.000Z',
    networkConditions:{...STARTUP_NETWORK},cacheDisabled:true,serviceWorkersBlocked:true,navStart:100,
    documentStart:100.01,documentWall:1000,performanceOrigin:1_000_001,encodedTotal:paths.length*160,
    endMs:380,feedbackMs:95,feedbackText:'Checking graphics and loading available places\u2026',
    visibilityChanges:[],frame:{surfaceId,frameId,submittedMs:366,coverage:'refining',
      surface:{...projection,active_surface_id:surfaceId},canvasVisible:true,visibility:'visible',hasFocus:true,contours:true,qualityLabel:'Overview terrain',qualityVisible:true,
      controls,viewport:{width:1920,height:1080,dpr:1},drawingBuffer:{width:1600,height:880,dpr:1},
      scene:{calls:5,triangles:39000},framebuffer:Array.from({length:15},(_,index) => [index,34,102,255]),glError:0},
    input:{key:'ArrowLeft',trusted:true,atMs:419,surfaceId,before:[0,1,2],after:[1,1,2]},
    settled:{aoi,profile:'workstation',coverage:'settled',active_surface_id:'b'.repeat(64)},
    settledPose:[1,1,2],partialBytes:0,errors:[],
    requests:paths.map((path,index) => ({id:String(index),path,startMs:1,response:{atMs:110,status:200,headerBytes:100,
      cached:false,encoding:'identity'},chunks:[{atMs:125,encodedBytes:60,bodyBytes:60}],
      finish:{atMs:151,bytes:160},sha256:digest})),
  };
  return {row,plan:{aoi,descriptor,runtimeFiles:{...files},fixture:true}};
}

test('counts navigation headers and partial body arrivals without double counting delayed encoding events',()=>{
  const response = {startMs:0,response:{atMs:10,headerBytes:100},
    chunks:[{atMs:20,encodedBytes:0,bodyBytes:20},{atMs:30,encodedBytes:20,bodyBytes:0},
      {atMs:40,encodedBytes:45,bodyBytes:45}],finish:{atMs:50,bytes:165}};
  assert.equal(prePresentationBytes(response,9),0);
  assert.equal(prePresentationBytes(response,25),120);
  assert.equal(prePresentationBytes(response,35),120);
  assert.equal(prePresentationBytes(response,45),165);
  assert.equal(prePresentationBytes(response,55),165);
});

test('requires actual timed ready state, cold responses and exact coarse receipt identity',()=>{
  const {row,plan} = capture();
  assert.equal(checkStartupCase(row,plan).status,'pass');
  for (const corrupt of [
    row => {row.feedbackMs=1001;},row => {row.endMs=10001;},
    row => {row.frame.surfaceId='b'.repeat(64);},row => {row.frame.framebuffer.fill([0,0,0,255]);},
    row => {row.input.trusted=false;},row => {row.requests[0].response.cached=true;},
    row => {row.requests.pop();},row => {row.requests[0].sha256='b'.repeat(64);},
  ]) {
    const negative = structuredClone(row);
    corrupt(negative);
    assert.equal(checkStartupCase(negative,plan).status,'fail');
  }
});

test('forbidden speculative transfers still count prior to presentation, even without a completed body',()=>{
  const {row,plan} = capture();
  const path = 'data/'+aoi+'/terrain_nao.rgba8.bin';
  plan.runtimeFiles[path] = digest;
  row.requests.push({id:'early-canonical',path,startMs:80,response:{atMs:110,status:200,headerBytes:137,
    cached:false,encoding:'identity'},chunks:[{atMs:124,encodedBytes:0,bodyBytes:4*1024*1024}],
  finish:null,sha256:null});
  row.partialBytes = 137+4*1024*1024;
  row.encodedTotal += row.partialBytes;
  const result = checkStartupCase(row,plan);
  assert.equal(result.status,'fail');
  assert.ok(result.errors.includes('unexpected_early_request'));
  assert.ok(result.errors.includes('startup_transfer_limit_or_accounting'));
  assert.equal(result.partial_bytes,row.partialBytes);
  assert.equal(result.values.transferred_bytes,row.encodedTotal);
});

test('software fixture cannot certify the reference even when both observed budgets pass',()=>{
  const {row,plan} = capture();
  assert.equal(checkStartupCase(row,{...plan,fixture:false}).status,'fail');
});
