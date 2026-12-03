import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import test from 'node:test';
import {checkDisposal} from '../tools/release/check_disposal.mjs';

function fixture() {
  const first = {aoi:'anza_borrego_01',profile:'workstation'};
  const second = {aoi:'st_helens_01',profile:'mobile_ar'};
  const budget = {frame_tris_max:500,terrain_tris_max:400,entity_tris_max:100,draw_calls_max:10,
    texture_bytes_max:8192,max_texture_dim:64,terrain_tex_samples_max:8,web_payload_bytes_max:8192};
  const chunks = sha256 => Array.from({length:16},(_,i)=>({id:`c${Math.floor(i/4)}_${i%4}`,k:0,sha256}));
  const a = {budget,settled:chunks('a'.repeat(64)),refining:chunks('b'.repeat(64))};
  const b = {budget,settled:chunks('c'.repeat(64)),refining:chunks('d'.repeat(64))};
  const plan = {contentId:'e'.repeat(64),checkerHash:'f'.repeat(64),runtimeFiles:100,first,second,cacheAllowance:{},
    contexts:{'anza_borrego_01/workstation':a,'st_helens_01/mobile_ar':b}};
  const transcript = [];
  function sample(context, generation, coverage) {
    const surface = {...context,generation,coverage,chunks:plan.contexts[`${context.aoi}/${context.profile}`][coverage],textures:[]};
    const id = createHash('sha256').update(JSON.stringify(surface)).digest('hex');
    const resources = {
      status:'current',errors:[],terrainSamples:1,encodedProfileBytes:100,
      passes:[{id:'terrain-surface',scope:'terrain',triangles:100,draws:2},{id:'composite',scope:'overhead',triangles:1,draws:1}],
      textures:[{id:'height',width:16,height:16,format:'r8'}],counts:{geometries:16,textures:1,renderTargets:0},
      reconciledTextureHandles:1,
      inventory:{passes:[{id:'terrain-surface',scope:'terrain'},{id:'composite',scope:'overhead'}],textureIds:['height']},
    };
    const frame = {frameId:transcript.length+1,context:{...context,generation,coverage},mode:'scene',activeSurfaceId:id,
      surface:{...surface,active_surface_id:id},whole:{calls:3,triangles:101},scene:{calls:2,triangles:100},resources};
    transcript.push(frame);
    return frame;
  }
  const cycles = [];
  let generation = 1;
  sample(first,generation,'settled');
  for (let index=1;index<=20;index++) {
    generation++;
    sample(second,generation,'refining');
    const away = sample(second,generation,'settled');
    generation++;
    sample(first,generation,'refining');
    const returned = sample(first,generation,'settled');
    cycles.push({cycleId:`switch-return-${index}`,awayFrameId:away.frameId,returnedFrameId:returned.frameId});
  }
  const binding = {contentId:plan.contentId,checkerHash:plan.checkerHash,verifiedRuntimeFiles:plan.runtimeFiles};
  const raw = {schema:2,kind:'integrated-headless-functional-resource-capture',contentId:plan.contentId,
    checkerHash:plan.checkerHash,browser:'fixture',softwareWebGL:true,browserErrors:[],baselineFrameId:1,cycles,transcript,
    contentBinding:{before:{...binding},after:{...binding}},disposal:{status:'pass'}};
  return {raw, plan};
}

test('20 synthetic cycles are independently reconciled from every observed frame', () => {
  const {raw,plan} = fixture();
  const result = checkDisposal(raw,plan);
  assert.equal(result.status,'pass',JSON.stringify(result.errors));
  assert.equal(result.cycles,20);
  assert.equal(result.frames,81);
});

test('a hidden transit allocation or a leaky return fails despite a cached pass', () => {
  const {raw,plan} = fixture();
  raw.transcript[1].resources.textures[0].width = 256;
  raw.transcript[80].resources.counts.geometries++;
  const result = checkDisposal(raw,plan);
  assert.equal(result.status,'fail');
  assert(result.errors.some(reason=>reason.startsWith('unreconciled_or_over_budget')));
  assert(result.errors.some(reason=>reason.startsWith('geometries:')));
});

test('cropped transitions, duplicate generations and different content cannot pass', () => {
  const {raw,plan} = fixture();
  raw.transcript.splice(1,1);
  assert.equal(checkDisposal(raw,plan).status,'fail');
  const second = fixture();
  second.raw.cycles[1].returnedFrameId = second.raw.cycles[0].returnedFrameId;
  assert.equal(checkDisposal(second.raw,second.plan).status,'fail');
  const third = fixture();
  third.raw.contentId = '0'.repeat(64);
  assert.equal(checkDisposal(third.raw,third.plan).status,'fail');
  const fourth = fixture();
  fourth.raw.contentBinding.after.verifiedRuntimeFiles--;
  assert.deepEqual(checkDisposal(fourth.raw,fourth.plan).errors,['unbound_resource_inventory']);
});
