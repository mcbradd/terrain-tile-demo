// Pure C08 acceptance rules. Synthetic inputs test rules, never certify a device.
import {denseArray, identifier} from './validation.mjs';

export const TIMING_CONTRACT_VERSION = 1;
export const LIMITS = Object.freeze({p95: 20, p99: 33.333, slowFraction: 0.02, gpuP95: 12});

function percentile(values, fraction) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(sorted.length * fraction) - 1)];
}

export function evaluateTimingTrace(trace) {
  const unavailable = [];
  const frames = Array.isArray(trace.frames) ? Array.from(trace.frames) : [];
  const schedule = Array.isArray(trace.schedule) ? Array.from(trace.schedule) : [];
  const environment = trace.environment ?? {};
  if (environment.width !== 1920 || environment.height !== 1080 || environment.dpr !== 1 ||
      environment.refreshHz !== 60 || !identifier(environment.device) || !identifier(environment.browser)) {
    unavailable.push('reference_environment_mismatch');
  }
  if (!Number.isInteger(trace.warmupFrames) || trace.warmupFrames < 60) unavailable.push('insufficient_warmup');
  if (frames.length < 600) unavailable.push('insufficient_frames');
  const scheduleValid = denseArray(trace.schedule) && schedule.length === frames.length &&
    schedule.every(slot => identifier(slot?.frameId) && identifier(slot?.queryId)) &&
    new Set(schedule.map(slot => slot.frameId)).size === schedule.length &&
    new Set(schedule.map(slot => slot.queryId)).size === schedule.length;
  if (!scheduleValid) unavailable.push('invalid_frame_query_schedule');

  const validInterval = frame => Number.isFinite(frame?.intervalMs) && frame.intervalMs > 0;
  const frameValid = denseArray(trace.frames) && frames.length > 0 && frames.every((frame, index) => {
    if (!validInterval(frame) || frame.foreground !== true || !Number.isFinite(frame.startMs) ||
        !identifier(frame.frameId) || frame.frameId !== schedule[index]?.frameId) return false;
    const previous = frames[index - 1];
    return index === 0 ? frame.startMs === 0 :
      Math.abs(frame.startMs - previous.startMs - previous.intervalMs) < 0.001;
  });
  if (!frameValid) unavailable.push('invalid_or_discontinuous_frame_coverage');

  const queryCounts = new Map();
  for (const frame of frames) {
    if (identifier(frame?.queryId)) queryCounts.set(frame.queryId, (queryCounts.get(frame.queryId) ?? 0) + 1);
  }
  const gpu = [];
  const gpuDropReasons = [];
  for (let index = 0; index < Math.max(frames.length, schedule.length); index++) {
    const frame = frames[index];
    const slot = schedule[index];
    if (frame?.gpuStatus !== 'valid') gpuDropReasons.push(frame?.gpuStatus ?? 'missing');
    else if (!identifier(frame.queryId) || queryCounts.get(frame.queryId) !== 1) gpuDropReasons.push('invalid_query_id');
    else if (frame.queryId !== slot?.queryId || frame.frameId !== slot.frameId) gpuDropReasons.push('query_schedule_mismatch');
    else if (!Number.isFinite(frame.gpuMs) || frame.gpuMs < 0) gpuDropReasons.push('invalid_query_result');
    else gpu.push(frame.gpuMs);
  }
  if (!scheduleValid || gpuDropReasons.length || !frames.length) unavailable.push('incomplete_gpu_coverage');

  const intervals = frames.filter(validInterval).map(frame => frame.intervalMs);
  const metrics = intervals.length ? {
    p50: percentile(intervals, .5), p95: percentile(intervals, .95), p99: percentile(intervals, .99),
    slowFraction: intervals.filter(v => v > 25).length / intervals.length,
    literalMissedDeadlines: intervals.filter(v => v > 16.667).length,
    deliveredMeanHz: 1000 * intervals.length / intervals.reduce((a, b) => a + b, 0),
    gpuP95: gpu.length ? percentile(gpu, .95) : null,
  } : null;
  const failures = metrics ? Object.entries(LIMITS).filter(([key, limit]) =>
    metrics[key] !== null && metrics[key] > limit).map(([key]) => key) : [];
  return {
    contractVersion: TIMING_CONTRACT_VERSION,
    status: failures.length ? 'fail' : unavailable.length ? 'unavailable' : 'pass',
    unavailable, failures, metrics,
    coverage: {scheduled: schedule.length, validFrameIntervals: intervals.length,
      validGpuQueries: gpu.length, gpuDropReasons},
  };
}

export function rankSustainedWorkloads(results) {
  const ids = ['B1', 'B2', 'B3', 'B4'];
  if (!denseArray(results) || results.length !== 4 || new Set(results.map(r => r?.id)).size !== 4 ||
      results.some(r => !ids.includes(r?.id) || !completeShortObservation(r.observation))) {
    throw new Error('Four complete B1–B4 observations are required before sustained selection');
  }
  const score = r => Math.max(...Object.entries(LIMITS).map(([key, cap]) => r.observation.metrics[key] / cap));
  const order = [...results].sort((a, b) => score(b) - score(a) || ids.indexOf(a.id) - ids.indexOf(b.id));
  const metricWorst = Object.fromEntries(Object.keys(LIMITS).map(key => [key,
    [...results].sort((a, b) => b.observation.metrics[key] - a.observation.metrics[key] || ids.indexOf(a.id) - ids.indexOf(b.id))[0].id]));
  return {selected: order[0].id, score: score(order[0]), metricWorst,
    shortSuitePassed: results.every(r => r.observation.status === 'pass')};
}

function completeShortObservation(observation) {
  if (!['pass', 'fail'].includes(observation?.status) || observation.contractVersion !== TIMING_CONTRACT_VERSION ||
      !Array.isArray(observation.unavailable) || observation.unavailable.length !== 0) return false;
  const {metrics, coverage} = observation;
  if (!coverage || !Number.isSafeInteger(coverage.scheduled) || coverage.scheduled < 600 ||
      coverage.validFrameIntervals !== coverage.scheduled || coverage.validGpuQueries !== coverage.scheduled ||
      !Array.isArray(coverage.gpuDropReasons) || coverage.gpuDropReasons.length !== 0 ||
      !Object.keys(LIMITS).every(key => Number.isFinite(metrics?.[key]))) return false;
  const {p95, p99, slowFraction, gpuP95} = metrics;
  if (p95 <= 0 || p99 < p95 || slowFraction < 0 || slowFraction > 1 || gpuP95 < 0) return false;
  const passesLimits = Object.entries(LIMITS).every(([key, limit]) => metrics[key] <= limit);
  return passesLimits === (observation.status === 'pass');
}

// Windows include every interval overlapping their time span (including a long
// frame crossing a boundary). Rebase only for local evaluation; raw data remains
// in the input and the full-run continuity check prevents joining sparse pieces.
export function evaluateSustainedTrace(trace) {
  const complete = evaluateTimingTrace(trace);
  const frames = Array.isArray(trace.frames) ? Array.from(trace.frames) : [];
  const last = frames.at(-1);
  const endMs = last ? last.startMs + last.intervalMs : 0;
  const durationValid = Number.isFinite(endMs) && endMs >= 300000;
  const windows = Array.from({length: 10}, (_, index) => {
    const startMs = index * 30000;
    const stopMs = startMs + 30000;
    const overlapping = frames.flatMap((frame, index) =>
      frame && frame.startMs < stopMs && frame.startMs + frame.intervalMs > startMs ? [{frame, index}] : []);
    const origin = overlapping[0]?.frame.startMs ?? 0;
    const result = evaluateTimingTrace({...trace,
      frames: overlapping.map(({frame}) => ({...frame, startMs: frame.startMs - origin})),
      schedule: overlapping.map(({index}) => trace.schedule?.[index])});
    const lastFrame = overlapping.at(-1)?.frame;
    const covered = overlapping.length > 0 && origin <= startMs + .001 &&
      lastFrame.startMs + lastFrame.intervalMs >= stopMs - .001;
    if (!covered) {
      result.unavailable.push('incomplete_window_duration');
      if (result.status === 'pass') result.status = 'unavailable';
    }
    return {index, startMs, stopMs, ...result};
  });
  const unavailable = [...complete.unavailable];
  if (!durationValid) unavailable.push('insufficient_sustained_duration');
  if (windows.some(w => w.unavailable.length)) unavailable.push('invalid_required_window');
  return {contractVersion: TIMING_CONTRACT_VERSION,
    status: complete.status === 'fail' || windows.some(w => w.status === 'fail') ? 'fail' :
      unavailable.length ? 'unavailable' : 'pass',
    durationMs: endMs, requiredDurationMs: 300000, unavailable, complete, windows};
}
