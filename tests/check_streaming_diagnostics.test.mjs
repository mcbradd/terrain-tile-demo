import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import test from 'node:test';
import {checkStreamingDiagnostics} from '../tools/release/check_streaming_diagnostics.mjs';

const ctx=(aoi,profile)=>({aoi,profile});
const first=ctx('anza_borrego_01','workstation');
const second=ctx('st_helens_01','mobile_ar');
const returned=ctx(first.aoi,second.profile);
const chunks=Array.from({length:16},(_,i)=>({id:`c${Math.floor(i/4)}_${i%4}`,k:2,sha256:'1'.repeat(64),
  edge_sha256:Array(4).fill('2'.repeat(64))}));
const textures=['3'.repeat(64),'4'.repeat(64)];
const budget={frame_tris_max:500,terrain_tris_max:400,entity_tris_max:100,draw_calls_max:10,
  texture_bytes_max:4096,max_texture_dim:32,terrain_tex_samples_max:8,web_payload_bytes_max:8192};
const contentId='5'.repeat(64),checkerHash='6'.repeat(64),contentManifestSha256='7'.repeat(64);
const planned={budget,refining:chunks,settled:chunks,refiningTextures:textures,settledTextures:textures};
const plan={first,second,contentId,checkerHash,contentManifestSha256,runtimeFiles:12,contexts:{
  [`${first.aoi}/${first.profile}`]:planned,[`${second.aoi}/${second.profile}`]:planned,
  [`${returned.aoi}/${returned.profile}`]:planned,
}};
const unavailable={status:'unavailable',reason:'Fixture browser does not expose heap estimates'};

function frame(context,generation,coverage,frameId,target=[5,2,3],debug='none') {
  const identity={...context,generation,coverage,chunks,textures};
  const surface={...identity,active_surface_id:createHash('sha256').update(JSON.stringify(identity)).digest('hex')};
  return {context:{...context,generation,coverage},effective:{debug},lodTint:debug==='lod'?.5:0,
    surface,activeSurfaceId:surface.active_surface_id,frameId,timestampMs:16*frameId,cpuSubmissionMs:4,
    camera:{target},whole:{calls:4,triangles:102},resources:{status:'current',errors:[],
      passes:[{id:'terrain',scope:'terrain',draws:2,triangles:100},{id:'composite',scope:'overhead',draws:1,triangles:1},
        {id:'debug-wireframe',scope:'overhead',draws:1,triangles:1}],
      textures:[{id:'height',format:'r8',width:16,height:16}],terrainSamples:2,encodedProfileBytes:500,
      inventory:{passes:[{id:'terrain',scope:'terrain'},{id:'composite',scope:'overhead'},
        {id:'debug-wireframe',scope:'overhead'}],textureIds:['height']},
    }};
}
function requests(context,indices) {
  return indices.map((index,timeMs)=>({chunkId:chunks[index].id,timeMs,
    path:`/project/data/${context.aoi}/terrain_${chunks[index].id}_lod2.glb`}));
}
function trace(frames) {return {frames,overflow:false,jsHeap:{before:unavailable,after:unavailable}};}
function fixture() {
  const binding={contentId,checkerHash,contentManifestSha256,verifiedRuntimeFiles:plan.runtimeFiles};
  const movement=[first,second].map(context=>{
    const frames=[frame(context,1,'refining',1),frame(context,1,'settled',2)];
    return {context,control:requests(context,[0,1,2,3,4]),requests:requests(context,[0,1,2,3,5]),
      movement:{before:[0,0,0],after:[5,2,3]},settled:{surface:frames[1].surface,target:[5,2,3]},...trace(frames)};
  });
  const initial=frame(first,1,'settled',1);
  const superseded=frame(second,2,'refining',2);
  const terminal=frame(returned,3,'settled',3);
  const rapidSwitch={local:first,alternate:second,returned,superseded:superseded.surface,terminal:terminal.surface,
    heldRequests:requests(second,[0,1,2,3]),...trace([initial,superseded,terminal])};
  const debug={local:first,...trace([frame(first,1,'settled',1,undefined,'wireframe'),frame(first,1,'settled',2,undefined,'lod')])};
  return {schema:1,kind:'interactive-streaming-diagnostics',scope:'software-browser-observation',browser:'fixture',
    contentId,checkerHash,before:{...binding},after:{...binding},movement,rapidSwitch,debug};
}

test('physical render counters and frame identities prove both movements, supersession and debug scopes',()=>{
  const result=checkStreamingDiagnostics(fixture(),plan);
  assert.equal(result.status,'pass',JSON.stringify(result.errors));
});

test('static ordering, real camera resets, stale generations and missing LOD tint fail',()=>{
  const raw=fixture();
  raw.movement[0].requests=raw.movement[0].control;
  raw.movement[1].frames[1].camera.target=[0,0,0];
  raw.rapidSwitch.frames[1]=frame(second,2,'settled',2);
  raw.debug.frames[1].lodTint=0;
  assert.equal(checkStreamingDiagnostics(raw,plan).errors.length,4);
});

test('a stale frozen runtime or missing separate JS heap report cannot pass',()=>{
  const raw=fixture();
  raw.after.contentManifestSha256='0'.repeat(64);
  assert.deepEqual(checkStreamingDiagnostics(raw,plan).errors,['unbound_streaming_diagnostics']);
  const missing=fixture();
  delete missing.movement[0].jsHeap;
  assert.equal(checkStreamingDiagnostics(missing,plan).status,'fail');
});
