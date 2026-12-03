import test from 'node:test';
import assert from 'node:assert/strict';
import {textureResidency, evaluateResources, evaluateDisposal} from '../tools/capture/performance/resources.mjs';
const budget = {frame_tris_max: 100, terrain_tris_max: 60, entity_tris_max: 30, draw_calls_max: 4,
  texture_bytes_max: 100, max_texture_dim: 8, terrain_tex_samples_max: 4, web_payload_bytes_max: 1000};
const observation = () => ({passes: [{scope: 'terrain', triangles: 60, draws: 2}, {scope: 'entities', triangles: 30, draws: 1}],
  textures: [{id: 'atlas', width: 4, height: 4, format: 'rgba8'}], terrainSamples: 4, encodedProfileBytes: 900});
test('residency includes NPOT mips, layers and multisample storage', () => {
  assert.equal(textureResidency({width: 3, height: 5, format: 'rgba8', levels: 3}), (15 + 2 + 1) * 4);
  assert.equal(textureResidency({width: 4, height: 4, format: 'r32f', layers: 6, samples: 4}), 1536);
  assert.throws(() => textureResidency({width: 4, height: 4, format: 'guessed_compression'}));
});
test('content fit cannot hide overhead or transient overlap', () => {
  const input = observation(); assert.equal(evaluateResources(input, budget).status, 'pass');
  input.passes.push({scope: 'overhead', triangles: 11, draws: 2});
  const result = evaluateResources(input, budget);
  assert.equal(result.status, 'fail'); assert.ok(result.errors.includes('frameTriangles')); assert.ok(result.errors.includes('draws'));
});
test('encoded bytes and resident texture allocations have independent gates', () => {
  const input = observation(); input.textures.push({id: 'refinement', width: 4, height: 4, format: 'rgba8'});
  assert.deepEqual(evaluateResources(input, budget).errors, ['textureBytes']);
  input.textures.pop(); input.encodedProfileBytes = 1001;
  assert.deepEqual(evaluateResources(input, budget).errors, ['encodedProfileBytes']);
  input.textures.push({...input.textures[0]}); assert.throws(() => evaluateResources(input, budget));
});
test('twenty returns require disposal and reject growth despite a generous cache cap', () => {
  const baseline = {geometries: 4, textures: 2, renderTargets: 1};
  const cycles = Array.from({length: 20}, () => ({...baseline, disposed: true}));
  assert.equal(evaluateDisposal(baseline, cycles).status, 'pass');
  assert.equal(evaluateDisposal(baseline, cycles.slice(1)).status, 'fail');
  cycles[10].disposed = false; assert.equal(evaluateDisposal(baseline, cycles).status, 'fail');
  cycles[10].disposed = true; cycles.forEach((c, i) => {c.geometries += i;});
  assert.ok(evaluateDisposal(baseline, cycles, {geometries: 20}).errors.includes('monotonic_growth:geometries'));
});
