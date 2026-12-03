import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {WORKLOADS, shortWorkloadMatrix, validateWorkloadCoverage, validateHeroSubmission} from '../tools/capture/performance/workloads.mjs';

const hash = text => createHash('sha256').update(text).digest('hex');
const asset = {revisionHash: hash('fixture-revision'), highestSupportedLod: 0, maximumCount: 1};
const hero = {instanceId: 'generator-1', visible: true, submitted: true, materialPath: 'pbr',
  revisionHash: asset.revisionHash, lod: 0};
const budget = {frame_tris_max: 100, terrain_tris_max: 60, entity_tris_max: 30, draw_calls_max: 4,
  texture_bytes_max: 100, max_texture_dim: 8, terrain_tex_samples_max: 4, web_payload_bytes_max: 1000};

function captureFixture() {
  const reference = {device: 'fixture desktop', browser: 'fixture browser', browserVersion: '1', renderer: 'fixture renderer'};
  const capturePlan = {contentId: hash('fixture content'), checkerHash: hash('fixture checker'), reference, cases: []};
  const records = shortWorkloadMatrix().map(cell => {
    const {caseId, aoi, profile, workload} = cell;
    const heroEnabled = workload.heroCount > 0;
    const passes = [{id: 'terrain', scope: 'terrain', triangles: 40, draws: 1},
      {id: 'composite', scope: 'overhead', triangles: 2, draws: 1}];
    if (heroEnabled) passes.push({id: 'hero', scope: 'entities', triangles: 20, draws: 1});
    const planned = {caseId, workloadHash: hash(`workload ${workload.id}`), activeSurfaceId: hash(`surface ${aoi}/${profile}`),
      heroAsset: heroEnabled ? asset : null, budget, resourceInventory: {
        passes: passes.map(({id, scope}) => ({id, scope})), textureIds: ['height-data'],
      }};
    capturePlan.cases.push(planned);
    const intervalMs = 1000 / 60;
    const schedule = Array.from({length: 600}, (_, i) => ({frameId: `frame-${i}`, queryId: `query-${i}`}));
    return {caseId, aoi, profile, workloadId: workload.id, contentId: capturePlan.contentId,
      checkerHash: capturePlan.checkerHash, workloadHash: planned.workloadHash, activeSurfaceId: planned.activeSurfaceId,
      effective: {baseMap: workload.baseMap, display: workload.display, overlays: [...workload.overlays],
        debug: false, terrainSubmitted: true, heroes: heroEnabled ? [{...hero}] : []},
      trace: {environment: {...reference, width: 1920, height: 1080, dpr: 1, refreshHz: 60}, warmupFrames: 60, schedule,
        frames: schedule.map((ids, i) => ({...ids, startMs: i * intervalMs, intervalMs,
          foreground: true, gpuStatus: 'valid', gpuMs: 8}))},
      resources: {passes, textures: [{id: 'height-data', width: 4, height: 4, format: 'rg8'}],
        terrainSamples: 4, encodedProfileBytes: 500},
    };
  });
  return {records, capturePlan};
}

test('matrix contains all thirty unique AOI/profile/workload cells', () => {
  const matrix = shortWorkloadMatrix();
  assert.equal(matrix.length, 30);
  assert.equal(new Set(matrix.map(c => c.caseId)).size, 30);
  const {records, capturePlan} = captureFixture();
  assert.equal(validateWorkloadCoverage(records, capturePlan).status, 'pass');
});
test('missing, duplicate and unavailable cells block aggregate', () => {
  const {records, capturePlan} = captureFixture();
  assert.equal(validateWorkloadCoverage(records.slice(1), capturePlan).status, 'fail');
  assert.equal(validateWorkloadCoverage([...records, records[0]], capturePlan).status, 'fail');
  const sparse = [...records]; delete sparse[12];
  assert.equal(validateWorkloadCoverage(sparse, capturePlan).status, 'fail');
  records[12].trace.frames[1].gpuStatus = 'missing';
  assert.ok(validateWorkloadCoverage(records, capturePlan).errors.includes(`timing_not_passed:${records[12].caseId}`));
});
test('case IDs and pass assertions alone never certify the workload matrix', () => {
  const results = shortWorkloadMatrix().map(c => ({caseId: c.caseId, status: 'pass'}));
  assert.equal(validateWorkloadCoverage(results).status, 'fail');
  const {capturePlan} = captureFixture();
  assert.equal(validateWorkloadCoverage(results, capturePlan).status, 'fail');
});
test('aggregate cross-checks committed surface, device, effective scene, and resource inventory', () => {
  const {records, capturePlan} = captureFixture();
  const b0 = records[0];
  const b1 = records[1];
  const b2 = records[2];
  const b3 = records[3];
  const b4 = records[4];
  b0.activeSurfaceId = hash('wrong surface');
  b1.trace.environment.browserVersion = 'different browser';
  b2.effective.overlays[b2.effective.overlays.indexOf('streams')] = 'entities';
  b3.resources.passes = b3.resources.passes.filter(pass => pass.id !== 'composite');
  b4.effective.display = 'opaque';
  const result = validateWorkloadCoverage(records, capturePlan);
  assert.deepEqual(result.errors, [`identity_mismatch:${b0.caseId}`, `identity_mismatch:${b1.caseId}`,
    `ineffective_workload:${b2.caseId}`, `invalid_resources:${b3.caseId}`, `ineffective_workload:${b4.caseId}`]);
  capturePlan.cases[0].workloadHash = 'malformed';
  assert.deepEqual(validateWorkloadCoverage(records, capturePlan).errors, ['invalid_capture_plan']);
});
test('scene definitions distinguish terrain-only, full class and additive preview', () => {
  assert.deepEqual(WORKLOADS[0].overlays, []);
  assert.equal(WORKLOADS[3].baseMap, 'surface');
  assert.equal(WORKLOADS[4].display, 'additive-preview');
  assert.ok(WORKLOADS.slice(1).every(w => w.overlays.includes('entities')));
});
test('hero must be visible, submitted, correct LOD/revision/PBR and exactly at cap', () => {
  assert.equal(validateHeroSubmission('B1', asset, [hero]), true);
  assert.equal(validateHeroSubmission('B0', asset, []), true);
  assert.equal(validateHeroSubmission('B0', asset, [hero]), false);
  for (const patch of [{visible: false}, {submitted: false}, {materialPath: 'flat'}, {lod: 1}, {revisionHash: 'old'}])
    assert.equal(validateHeroSubmission('B2', asset, [{...hero, ...patch}]), false);
  assert.equal(validateHeroSubmission('B3', asset, []), false);
  assert.equal(validateHeroSubmission('B3', asset, Array(1)), false);
  assert.equal(validateHeroSubmission('B4', asset, [hero, hero]), false);
  assert.equal(validateHeroSubmission('B4', {...asset, maximumCount: 2}, [hero, {...hero}]), false);
  assert.equal(validateHeroSubmission('B4', {...asset, maximumCount: 2}, [hero, {...hero, instanceId: 'generator-2'}]), true);
});
