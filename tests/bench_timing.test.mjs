import test from 'node:test';
import assert from 'node:assert/strict';
import {evaluateTimingTrace, rankSustainedWorkloads, evaluateSustainedTrace} from '../tools/capture/performance/timing.mjs';

function trace(intervalMs = 1000 / 60, gpuMs = 8) {
  const input = {warmupFrames: 60, environment: {width: 1920, height: 1080, dpr: 1, refreshHz: 60,
    device: 'synthetic fixture', browser: 'synthetic'}};
  return scheduledTrace(input, 600, intervalMs, gpuMs);
}
function scheduledTrace(input, count, intervalMs = 1000 / 60, gpuMs = 8) {
  const schedule = Array.from({length: count}, (_, i) => ({frameId: `frame-${i}`, queryId: `query-${i}`}));
  return {...input, schedule, frames: schedule.map((slot, i) => ({...slot, startMs: i * intervalMs,
    intervalMs, gpuMs, gpuStatus: 'valid', foreground: true}))};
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
test('sparse frame slots cannot satisfy a declared 600-frame capture', () => {
  const input = trace();
  const first = input.frames[0];
  input.frames = Array(600);
  input.frames[0] = first;
  const sparse = evaluateTimingTrace(input);
  assert.equal(sparse.status, 'unavailable');
  assert.equal(sparse.coverage.scheduled, 600);
  assert.equal(sparse.coverage.validGpuQueries, 1);
  const middleGap = trace();
  delete middleGap.frames[1];
  assert.equal(evaluateTimingTrace(middleGap).status, 'unavailable');
});
test('frame timing requires the complete independent schedule and query pairing', () => {
  const input = trace();
  for (const mutate of [t => { delete t.schedule; }, t => { delete t.schedule[1]; },
    t => { t.schedule.push({frameId: 'frame-extra', queryId: 'query-extra'}); },
    t => { t.schedule[1].queryId = t.schedule[0].queryId; },
    t => { t.schedule[1].frameId = t.schedule[0].frameId; },
    t => { [t.frames[1].queryId, t.frames[2].queryId] = [t.frames[2].queryId, t.frames[1].queryId]; },
    t => { t.frames[1].frameId = t.frames[0].frameId; },
  ]) {
    const broken = structuredClone(input);
    mutate(broken);
    assert.equal(evaluateTimingTrace(broken).status, 'unavailable');
  }
  delete input.frames[1];
  assert.equal(evaluateTimingTrace(input).coverage.validFrameIntervals, 599);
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
test('rank rejects empty, non-finite or inconsistent metric summaries', () => {
  for (const metrics of [{}, {p95: NaN, p99: 20, slowFraction: 0, gpuP95: 8},
    {p95: 20, p99: Infinity, slowFraction: 0, gpuP95: 8},
    {p95: 20, p99: 10, slowFraction: 0, gpuP95: 8}]) {
    const results = ['B1', 'B2', 'B3', 'B4'].map(id => ({id, observation: evaluateTimingTrace(trace())}));
    results[0].observation.metrics = metrics;
    assert.throws(() => rankSustainedWorkloads(results));
  }
});

function sustained() {
  return scheduledTrace(trace(), 18000);
}
test('continuous five minute trace retains ten passing windows', () => {
  const result = evaluateSustainedTrace(sustained());
  assert.equal(result.status, 'pass');
  assert.equal(result.windows.length, 10);
  assert.ok(result.windows.every(w => w.status === 'pass'));
});
test('reusing a GPU query ID across sustained frames cannot certify its windows', () => {
  const input = sustained();
  for (const frame of input.frames) frame.queryId = 'only-query';
  assert.equal(evaluateSustainedTrace(input).status, 'unavailable');
});
test('a bad 30 second GPU window cannot hide in the overall distribution', () => {
  const input = sustained();
  for (let i = 7200; i < 7380; i++) input.frames[i].gpuMs = 15;
  const result = evaluateSustainedTrace(input);
  assert.equal(result.complete.status, 'pass');
  assert.equal(result.windows[4].status, 'fail');
  assert.equal(result.status, 'fail');
});
test('shortened and spliced sustained records never pass', () => {
  const short = sustained(); short.frames.pop();
  assert.equal(evaluateSustainedTrace(short).status, 'unavailable');
  const spliced = sustained(); spliced.frames.splice(6000, 100);
  const result = evaluateSustainedTrace(spliced);
  assert.equal(result.status, 'unavailable');
  assert.ok(result.unavailable.includes('invalid_or_discontinuous_frame_coverage'));
});
test('hidden or disjoint cluster invalidates its required window', () => {
  for (const field of ['foreground', 'gpuStatus']) {
    const input = sustained();
    for (let i = 10000; i < 10020; i++) input.frames[i][field] = field === 'foreground' ? false : 'disjoint';
    const result = evaluateSustainedTrace(input);
    assert.equal(result.status, 'unavailable');
    assert.equal(result.windows[5].status, 'unavailable');
  }
});
