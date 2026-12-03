import assert from 'node:assert/strict';
import test from 'node:test';
import {createHash} from 'node:crypto';
import {evaluateRawCapture} from '../tools/capture/performance/raw_acceptance.mjs';
import {REFERENCE_LAYOUT} from '../tools/capture/performance/reference_environment.mjs';
import {WORKLOADS} from '../tools/capture/performance/workloads.mjs';

// Synthetic contract fixture only. It is never a device observation.
function fixture(){
  const hash='a'.repeat(64),renderer='ANGLE (NVIDIA, fixture adapter)';
  const reference={device:'synthetic fixture',browser:'fixture',browserVersion:'1',renderer};
  const camera={position:[0,1,2],quaternion:[0,0,0,1],projection:[1,0,0,0,0,1,0,0,0,0,1,0,0,0,0,1],target:[0,0,0]};
  const runtimeFiles=Object.fromEntries(['index.html','app.js','config.json','data/anza_borrego_01/tile.json'].map(path=>[path,hash]));
  const plan={contentId:hash,checkerHash:hash,contentManifestSha256:'c'.repeat(64),runtimeFiles,verifiedRuntimeFiles:4,
    workloadHash:createHash('sha256').update(JSON.stringify(WORKLOADS[0])).digest('hex'),
    camera,activeSurfaceId:hash,aoi:'anza_borrego_01',
    profile:'mobile_ar',workloadId:'B0',duration:'short',layout:REFERENCE_LAYOUT,reference,
    resourceInventory:{passes:[{id:'terrain',scope:'terrain'},{id:'composite',scope:'overhead'}],textureIds:['color']},
    budget:{frame_tris_max:10,terrain_tris_max:10,entity_tris_max:0,draw_calls_max:3,texture_bytes_max:100,
      max_texture_dim:4,terrain_tex_samples_max:4,web_payload_bytes_max:1000}};
  const adapter={vendorId:0x10de,deviceId:0x2684};
  const environment={...reference,...REFERENCE_LAYOUT.viewport,scope:'reference',refreshHz:60,
    drawingBuffer:REFERENCE_LAYOUT.drawingBuffer,rendererSource:'unmasked-webgl',visibility:'visible',hasFocus:true,
    hardwareEvidence:{devices:[adapter],webgl:'enabled',glRenderer:renderer},displayModes:[{...adapter,refreshHz:60}],
    idleCadence:{foreground:true,refreshHz:60,intervalsMs:Array(120).fill(1000/60)},qualification:{hardware:true,cadence:true,viewport:true,drawingBuffer:true,foreground:true}};
  const samples=Array.from({length:601},(_,i)=>({frameId:i+61,timestampMs:i*1000/60,visibilityEpoch:0,foreground:true,
    mode:'scene',camera:structuredClone(camera),activeSurfaceId:hash,context:{aoi:plan.aoi,profile:plan.profile,coverage:'settled',generation:1},
    viewport:REFERENCE_LAYOUT.viewport,drawingBuffer:REFERENCE_LAYOUT.drawingBuffer,
    effective:{baseMap:'terrain',display:'flat-opaque',actualSessionBlend:null,debug:'none',
      overlays:{contours:false,grid:false,entities:false,scatter:false,streams:false,state:false}},entities:[],
    scene:{calls:1,triangles:2},whole:{calls:2,triangles:3},resources:{status:'current',errors:[],
      passes:[{id:'terrain',scope:'terrain',draws:1,triangles:2},{id:'composite',scope:'overhead',draws:1,triangles:1}],
      textures:[{id:'color',width:2,height:2,format:'rgba8'}],terrainSamples:1,encodedProfileBytes:100}}));
  const frames=samples.slice(0,600).map((s,i)=>({frameId:String(s.frameId),queryId:`query-${s.frameId}`,
    startMs:s.timestampMs,intervalMs:samples[i+1].timestampMs-s.timestampMs,foreground:true,gpuStatus:'valid',gpuMs:2}));
  const raw={version:1,kind:'raw-renderer-capture',scope:'reference',...plan,workload:WORKLOADS[0],errors:[],
    contentBinding:{...Object.fromEntries(['before','after'].map(stage=>[stage,{contentId:hash,checkerHash:hash,
      contentManifestSha256:plan.contentManifestSha256,verifiedRuntimeFiles:4}])),
      browser:{files:{...runtimeFiles},duringTimingRequests:0}},
    trace:{environment,warmupFrames:60,frames,schedule:frames.map(({frameId,queryId})=>({frameId,queryId}))},
    samples:samples.slice(0,600),terminalSample:samples[600],queryRecords:[
      ...Array.from({length:60},(_,i)=>({frameId:String(i+1),queryId:`query-${i+1}`})),
      ...frames.map(({frameId,queryId,gpuMs,gpuStatus})=>({frameId,queryId,gpuMs,gpuStatus}))]};
  return {raw,plan};
}
test('complete synthetic raw contract reconciles every frame',()=>{
  const {raw,plan}=fixture();assert.equal(evaluateRawCapture(raw,plan).status,'pass');
});
test('one concealed mid-run change fails despite green cached summary',()=>{
  const mutations=[r=>r.samples[100].activeSurfaceId='b'.repeat(64),r=>r.samples[100].drawingBuffer={width:1,height:1,dpr:1},
    r=>r.samples[100].frameId++,r=>r.samples[100].resources.textures=[],r=>r.samples[100].effective.overlays.state=true,
    r=>r.samples[100].whole.calls=1,r=>r.queryRecords[100].gpuMs=0,
    r=>r.samples[100].scene={calls:-42,triangles:-23},r=>r.samples[100].camera.position[0]=99,
    r=>r.workload={...r.workload,overlays:['state']},r=>r.queryRecords.splice(0,60),
    r=>r.trace.environment.idleCadence.intervalsMs=Array(120).fill(1000/30),
    r=>r.terminalSample.context={...r.terminalSample.context,aoi:'st_helens_01'}];
  for(const mutate of mutations){const {raw,plan}=fixture();mutate(raw);raw.timing={status:'pass'};
    assert.notEqual(evaluateRawCapture(raw,plan).status,'pass');}
});
test('qualification is recomputed and stale identity or software scope cannot pass',()=>{
  for(const mutate of [r=>r.scope='functional',r=>r.contentId='b'.repeat(64),
    r=>r.trace.environment.hardwareEvidence={devices:[]},r=>r.trace.environment.idleCadence.refreshHz=30,
    r=>delete r.contentBinding,r=>r.contentBinding.after.contentId='b'.repeat(64)]){
    const {raw,plan}=fixture();mutate(raw);assert.notEqual(evaluateRawCapture(raw,plan).status,'pass');
  }
});
test('missing independent context and sparse raw arrays remain unavailable',()=>{
  const {raw,plan}=fixture();assert.equal(evaluateRawCapture(raw,{}).status,'unavailable');
  delete raw.samples[100];assert.equal(evaluateRawCapture(raw,plan).status,'unavailable');
});

test('verified capture cannot invent subset counts, omit browser hashes or overlap runtime I/O',()=>{
  const mutations=[r=>{r.contentBinding.before.verifiedRuntimeFiles=1;r.contentBinding.after.verifiedRuntimeFiles=1},
    r=>r.contentBinding.before.contentManifestSha256='d'.repeat(64),r=>r.contentBinding.browser.duringTimingRequests++,
    r=>delete r.contentBinding.browser.files['app.js'],r=>r.contentBinding.browser.files['app.js']='d'.repeat(64),
    r=>r.contentBinding.browser.files['unbound.js']='d'.repeat(64)];
  for(const mutate of mutations){const {raw,plan}=fixture();mutate(raw);assert.notEqual(evaluateRawCapture(raw,plan).status,'pass');}
});
