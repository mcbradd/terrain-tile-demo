// Pure C08 acceptance rules. Synthetic inputs test rules, never certify a device.
export const TIMING_CONTRACT_VERSION = 1;
export const LIMITS = Object.freeze({p95: 20, p99: 33.333, slowFraction: 0.02, gpuP95: 12});

function percentile(values, fraction) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(sorted.length * fraction) - 1)];
}

export function evaluateTimingTrace(trace) {
  const unavailable = [];
  const frames = trace.frames ?? [];
  const environment = trace.environment ?? {};
  if (environment.width !== 1920 || environment.height !== 1080 || environment.dpr !== 1 ||
      environment.refreshHz !== 60 || !environment.device || !environment.browser) {
    unavailable.push('reference_environment_mismatch');
  }
  if (!Number.isInteger(trace.warmupFrames) || trace.warmupFrames < 60) unavailable.push('insufficient_warmup');
  if (frames.length < 600) unavailable.push('insufficient_frames');
  const frameValid = frames.length > 0 && frames.every((f, i) =>
    Number.isFinite(f.intervalMs) && f.intervalMs > 0 && f.foreground === true &&
    Number.isFinite(f.startMs) && (i === 0 ? f.startMs === 0 :
      Math.abs(f.startMs - frames[i - 1].startMs - frames[i - 1].intervalMs) < 0.001));
  if (!frameValid) unavailable.push('invalid_or_discontinuous_frame_coverage');
  const gpuValid = frames.length > 0 && frames.every(f =>
    f.gpuStatus === 'valid' && Number.isFinite(f.gpuMs) && f.gpuMs >= 0);
  if (!gpuValid) unavailable.push('incomplete_gpu_coverage');
  const intervals = frames.filter(f => Number.isFinite(f.intervalMs) && f.intervalMs > 0).map(f => f.intervalMs);
  const gpu = frames.filter(f => f.gpuStatus === 'valid' && Number.isFinite(f.gpuMs) && f.gpuMs >= 0).map(f => f.gpuMs);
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
    coverage: {scheduled: frames.length, validFrameIntervals: intervals.length,
      validGpuQueries: gpu.length, gpuDropReasons: frames.filter(f => f.gpuStatus !== 'valid').map(f => f.gpuStatus ?? 'missing')},
  };
}

export function rankSustainedWorkloads(results) {
  const ids = ['B1', 'B2', 'B3', 'B4'];
  if (results.length !== 4 || new Set(results.map(r => r.id)).size !== 4 ||
      results.some(r => !ids.includes(r.id) || r.observation.status === 'unavailable' ||
        r.observation.unavailable.length || !r.observation.metrics)) {
    throw new Error('Four complete B1–B4 observations are required before sustained selection');
  }
  const score = r => Math.max(...Object.entries(LIMITS).map(([key, cap]) => r.observation.metrics[key] / cap));
  const order = [...results].sort((a, b) => score(b) - score(a) || ids.indexOf(a.id) - ids.indexOf(b.id));
  const metricWorst = Object.fromEntries(Object.keys(LIMITS).map(key => [key,
    [...results].sort((a, b) => b.observation.metrics[key] - a.observation.metrics[key] || ids.indexOf(a.id) - ids.indexOf(b.id))[0].id]));
  return {selected: order[0].id, score: score(order[0]), metricWorst,
    shortSuitePassed: results.every(r => r.observation.status === 'pass')};
}
