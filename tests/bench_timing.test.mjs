import test from 'node:test';
import assert from 'node:assert/strict';
import {evaluateTimingTrace, rankSustainedWorkloads} from '../tools/capture/performance/timing.mjs';

function trace(intervalMs = 1000 / 60, gpuMs = 8) {
  return {warmupFrames: 60, environment: {width: 1920, height: 1080, dpr: 1, refreshHz: 60,
    device: 'synthetic fixture', browser: 'synthetic'},
  frames: Array.from({length: 600}, (_, i) => ({startMs: i * intervalMs, intervalMs, gpuMs, gpuStatus: 'valid', foreground: true}))};
}
test('healthy trace and exact GPU/frame limits pass', () => {
  assert.equal(evaluateTimingTrace(trace()).status, 'pass');
  assert.equal(evaluateTimingTrace(trace(20, 12)).status, 'pass');
});
test('steady 30 fps fails absolute criteria even with zero pacing variation', () => {
  const result = evaluateTimingTrace(trace(1000 / 30));
  assert.equal(result.status, 'fail');
  assert.ok(result.failures.includes('p95'));
  assert.equal(result.metrics.slowFraction, 1);
});
test('missing/disjoint GPU is retained and cannot pass by filtering samples', () => {
  for (const status of ['missing', 'disjoint']) {
    const input = trace(); input.frames[200].gpuStatus = status;
    const result = evaluateTimingTrace(input);
    assert.equal(result.status, 'unavailable');
    assert.equal(result.coverage.scheduled, 600);
    assert.equal(result.coverage.validGpuQueries, 599);
    assert.deepEqual(result.coverage.gpuDropReasons, [status]);
  }
});
test('hidden, discontinuous, insufficient and wrong-cadence samples cannot certify reference', () => {
  const cases = [t => {t.frames[20].foreground = false;}, t => {t.frames[20].startMs += 1;},
    t => {t.frames.pop();}, t => {t.warmupFrames = 59;}, t => {t.environment.refreshHz = 144;}];
  for (const mutate of cases) { const input = trace(); mutate(input); assert.equal(evaluateTimingTrace(input).status, 'unavailable'); }
});
test('sustained choice is deterministic across input order and preserves failing short cells', () => {
  const results = ['B4', 'B3', 'B2', 'B1'].map(id => ({id, observation: evaluateTimingTrace(trace())}));
  assert.equal(rankSustainedWorkloads(results).selected, 'B1');
  results[1].observation = evaluateTimingTrace(trace(1000 / 60, 15));
  const ranked = rankSustainedWorkloads(results);
  assert.equal(ranked.selected, 'B3'); assert.equal(ranked.metricWorst.gpuP95, 'B3');
  assert.equal(ranked.shortSuitePassed, false);
});
test('missing or unavailable short workload prevents sustained selection', () => {
  const results = ['B1', 'B2', 'B3', 'B4'].map(id => ({id, observation: evaluateTimingTrace(trace())}));
  assert.throws(() => rankSustainedWorkloads(results.slice(1)));
  results[2].observation.unavailable.push('hidden');
  assert.throws(() => rankSustainedWorkloads(results));
});
