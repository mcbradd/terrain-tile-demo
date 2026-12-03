import test from 'node:test';
import assert from 'node:assert/strict';
import {WORKLOADS, shortWorkloadMatrix, validateWorkloadCoverage, validateHeroSubmission} from '../tools/capture/performance/workloads.mjs';

test('matrix contains all thirty unique AOI/profile/workload cells', () => {
  const matrix = shortWorkloadMatrix();
  assert.equal(matrix.length, 30);
  assert.equal(new Set(matrix.map(c => c.caseId)).size, 30);
  assert.equal(validateWorkloadCoverage(matrix.map(c => ({caseId: c.caseId, status: 'pass'}))).status, 'pass');
});
test('missing, duplicate and unavailable cells block aggregate', () => {
  const results = shortWorkloadMatrix().map(c => ({caseId: c.caseId, status: 'pass'}));
  assert.equal(validateWorkloadCoverage(results.slice(1)).status, 'fail');
  assert.equal(validateWorkloadCoverage([...results, results[0]]).status, 'fail');
  results[12].status = 'unavailable';
  assert.equal(validateWorkloadCoverage(results).status, 'fail');
});
test('scene definitions distinguish terrain-only, full class and additive preview', () => {
  assert.deepEqual(WORKLOADS[0].overlays, []);
  assert.equal(WORKLOADS[3].baseMap, 'surface');
  assert.equal(WORKLOADS[4].display, 'additive-preview');
  assert.ok(WORKLOADS.slice(1).every(w => w.overlays.includes('entities')));
});
test('hero must be visible, submitted, correct LOD/revision/PBR and exactly at cap', () => {
  const asset = {revisionHash: 'fixture-revision', highestSupportedLod: 0, maximumCount: 1};
  const hero = {visible: true, submitted: true, materialPath: 'pbr', revisionHash: 'fixture-revision', lod: 0};
  assert.equal(validateHeroSubmission('B1', asset, [hero]), true);
  assert.equal(validateHeroSubmission('B0', asset, []), true);
  assert.equal(validateHeroSubmission('B0', asset, [hero]), false);
  for (const patch of [{visible: false}, {submitted: false}, {materialPath: 'flat'}, {lod: 1}, {revisionHash: 'old'}])
    assert.equal(validateHeroSubmission('B2', asset, [{...hero, ...patch}]), false);
  assert.equal(validateHeroSubmission('B3', asset, []), false);
  assert.equal(validateHeroSubmission('B4', asset, [hero, hero]), false);
});
