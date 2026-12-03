import test from 'node:test';
import assert from 'node:assert/strict';
import {textureResidency, evaluateResources, evaluateDisposal} from '../tools/capture/performance/resources.mjs';
const budget = {frame_tris_max: 100, terrain_tris_max: 60, entity_tris_max: 30, draw_calls_max: 4,
  texture_bytes_max: 100, max_texture_dim: 8, terrain_tex_samples_max: 4, web_payload_bytes_max: 1000};
const inventory = () => ({passes: [{id: 'mesh', scope: 'terrain'}, {id: 'hero', scope: 'entities'}], textureIds: ['atlas']});
const observation = () => ({passes: [{id: 'mesh', scope: 'terrain', triangles: 60, draws: 2},
  {id: 'hero', scope: 'entities', triangles: 30, draws: 1}],
  textures: [{id: 'atlas', width: 4, height: 4, format: 'rgba8'}], terrainSamples: 4, encodedProfileBytes: 900});
test('residency includes NPOT mips, layers and multisample storage', () => {
  assert.equal(textureResidency({width: 3, height: 5, format: 'rgba8', levels: 3}), (15 + 2 + 1) * 4);
  assert.equal(textureResidency({width: 4, height: 4, format: 'r32f', layers: 6, samples: 4}), 1536);
  assert.throws(() => textureResidency({width: 4, height: 4, format: 'guessed_compression'}));
});
test('content fit cannot hide overhead or transient overlap', () => {
  const input = observation();
  const expected = inventory();
  assert.equal(evaluateResources(input, budget, expected).status, 'pass');
  input.passes.push({id: 'composite', scope: 'overhead', triangles: 11, draws: 2});
  expected.passes.push({id: 'composite', scope: 'overhead'});
  const result = evaluateResources(input, budget, expected);
  assert.equal(result.status, 'fail'); assert.ok(result.errors.includes('frameTriangles')); assert.ok(result.errors.includes('draws'));
});
test('encoded bytes and resident texture allocations have independent gates', () => {
  const input = observation();
  const expected = inventory();
  input.textures.push({id: 'refinement', width: 4, height: 4, format: 'rgba8'});
  expected.textureIds.push('refinement');
  assert.deepEqual(evaluateResources(input, budget, expected).errors, ['textureBytes']);
  input.textures.pop();
  expected.textureIds.pop();
  input.encodedProfileBytes = 1001;
  assert.deepEqual(evaluateResources(input, budget, expected).errors, ['encodedProfileBytes']);
  input.textures.push({...input.textures[0]});
  assert.throws(() => evaluateResources(input, budget, expected));
});
test('an empty or zero-work resource observation cannot pass a terrain workload', () => {
  assert.throws(() => evaluateResources({passes: [], textures: [], terrainSamples: 0, encodedProfileBytes: 0},
    budget, inventory()));
  const input = observation();
  input.passes[0] = {...input.passes[0], triangles: 0, draws: 0};
  assert.throws(() => evaluateResources(input, budget, inventory()), /Incomplete renderer counters/);
});
test('a complete inventory detects omitted, sparse, or misclassified renderer entries', () => {
  const expected = inventory();
  for (const mutate of [input => { input.passes.pop(); }, input => { delete input.passes[1]; },
    input => { delete input.textures[0]; }, input => { input.passes[1].scope = 'overhead'; },
    input => { input.passes[1].id = input.passes[0].id; }]) {
    const input = observation();
    mutate(input);
    assert.throws(() => evaluateResources(input, budget, expected));
  }
  assert.throws(() => evaluateResources(observation(), budget), /inventory/);
});
test('twenty returns require disposal and reject growth despite a generous cache cap', () => {
  const baseline = {geometries: 4, textures: 2, renderTargets: 1};
  const cycles = Array.from({length: 20}, (_, index) => ({...baseline, disposed: true, cycleId: `cycle-${index}`}));
  assert.equal(evaluateDisposal(baseline, cycles).status, 'pass');
  assert.equal(evaluateDisposal(baseline, cycles.slice(1)).status, 'fail');
  cycles[10].disposed = false; assert.equal(evaluateDisposal(baseline, cycles).status, 'fail');
  cycles[10].disposed = true; cycles.forEach((c, i) => {c.geometries += i;});
  assert.ok(evaluateDisposal(baseline, cycles, {geometries: 20}).errors.includes('monotonic_growth:geometries'));
});
test('sparse cycles and disposal below warmed counts cannot pass', () => {
  const baseline = {geometries: 4, textures: 2, renderTargets: 1};
  const sparse = Array(20);
  sparse[0] = {...baseline, disposed: true, cycleId: 'cycle-0'};
  sparse[19] = {...baseline, disposed: true, cycleId: 'cycle-19'};
  assert.equal(evaluateDisposal(baseline, sparse).status, 'fail');
  const cleared = Array.from({length: 20}, (_, i) => ({geometries: 0, textures: 0, renderTargets: 0,
    disposed: true, cycleId: `cycle-${i}`}));
  const result = evaluateDisposal(baseline, cleared);
  assert.equal(result.status, 'fail');
  assert.ok(result.errors.includes('geometries:0'));
  const duplicate = Array(20).fill({...baseline, disposed: true, cycleId: 'same-cycle'});
  assert.ok(evaluateDisposal(baseline, duplicate).errors.includes('invalid_cycle_id:1'));
});
