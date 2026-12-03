import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import test from 'node:test';
import {checkPerformanceSurface} from '../tools/release/check_performance_surface.mjs';

function fixture() {
  const sha256 = '2'.repeat(64);
  const edge_sha256 = ['3'.repeat(64),'4'.repeat(64),'5'.repeat(64),'6'.repeat(64)];
  const chunks = Array.from({length:16},(_,index)=>({id:`c${Math.floor(index/4)}_${index%4}`,k:1,sha256,edge_sha256}));
  const textures = ['7'.repeat(64),'8'.repeat(64)];
  const files = {
    ...Object.fromEntries(chunks.map(chunk=>[`data/anza_borrego_01/terrain_${chunk.id}_lod1.glb`,sha256])),
    'data/anza_borrego_01/terrain_height.rg8.bin':textures[0],
    'data/anza_borrego_01/terrain_nao.rgba8.bin':textures[1],
  };
  const record = {aoi:'anza_borrego_01',profile:'workstation',generation:5,coverage:'settled',chunks,textures};
  const id = createHash('sha256').update(JSON.stringify(record)).digest('hex');
  const raw = {activeSurfaceId:id,trace:{environment:{surface:{...structuredClone(record),active_surface_id:id}}},
    contentBinding:{browser:{files:{...files}}},samples:[{context:{generation:5}}]};
  const plan = {aoi:record.aoi,profile:record.profile,activeSurfaceId:id,selectedSurface:{chunks,textures,requiredFiles:files}};
  return {raw,plan};
}

test('a settled surface is reconstructed from the frozen selection and exact fetched bytes',()=>{
  const {raw,plan} = fixture();
  assert.deepEqual(checkPerformanceSurface(raw,plan),[]);
});

test('a different LOD with an internally renamed surface ID cannot pass',()=>{
  const {raw,plan} = fixture();
  const surface = raw.trace.environment.surface;
  delete surface.active_surface_id;
  surface.chunks[0].k = 2;
  const replacement = createHash('sha256').update(JSON.stringify(surface)).digest('hex');
  surface.active_surface_id = replacement;
  raw.activeSurfaceId = replacement;
  plan.activeSurfaceId = replacement;
  assert.deepEqual(checkPerformanceSurface(raw,plan),['reference_active_surface_differs_from_frozen_selection']);
});

test('omitted texture bytes and changed rendered generations fail',()=>{
  const {raw,plan} = fixture();
  delete raw.contentBinding.browser.files['data/anza_borrego_01/terrain_height.rg8.bin'];
  assert.deepEqual(checkPerformanceSurface(raw,plan),['selected_surface_bytes_not_observed_by_browser']);
  raw.samples[0].context.generation++;
  assert.deepEqual(checkPerformanceSurface(raw,plan),['reference_active_surface_differs_from_frozen_selection']);
});
