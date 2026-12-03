import {createQueryCollector} from './queries.mjs';

// Explicit invocation only. Returns raw observations; never certifies its own environment.
export function captureSession(viewer, {environment, warmupFrames = 60, measuredFrames = 600,
  durationMs = 0, drainMs = 2000, timeoutMs = 420000, signal,
  isForeground = () => document.visibilityState === 'visible'} = {}) {
  if (!viewer?.observeFrames || viewer.gpuTimer || !Number.isInteger(warmupFrames) || warmupFrames < 60 ||
      !Number.isInteger(measuredFrames) || measuredFrames < 600 ||
      ![durationMs,drainMs,timeoutMs].every(Number.isFinite) || durationMs < 0 || drainMs < 0 || timeoutMs <= 0)
    throw new Error('Invalid capture configuration or occupied timer');
  signal?.throwIfAborted();
  const collector = createQueryCollector(viewer.renderer.getContext());
  const frames = [], samples = [], schedule = [];
  let seen = 0, previous = null, origin = null, stopping = false, unsubscribe;
  const timer = {begin:() => collector.begin(String(viewer.frameId)),end:() => collector.end()};
  viewer.gpuTimer = timer;
  return new Promise((resolve,reject) => {
    let watchdog, drainTimer;
    function cleanup() {
      clearTimeout(watchdog);clearTimeout(drainTimer);
      unsubscribe?.();
      signal?.removeEventListener('abort',abort);
      if (viewer.gpuTimer === timer) viewer.gpuTimer = null;
      collector.dispose();
    }
    function fail(error) {stopping = true;cleanup();reject(error);}
    function abort() {fail(signal.reason ?? new Error('Capture aborted'));}
    function finish() {
      cleanup();
      const queryMap = new Map(collector.records.map(record=>[record.frameId,record]));
      for (const frame of frames) Object.assign(frame,queryMap.get(frame.frameId));
      resolve({trace:{environment,warmupFrames,frames,schedule},samples});
    }
    function drain(deadline) {
      collector.poll();
      if (!collector.pendingCount || performance.now() >= deadline) {finish();return;}
      drainTimer = setTimeout(()=>drain(deadline),10);
    }
    unsubscribe = viewer.observeFrames(sample => {
      if (stopping) return;
      seen++;
      if (seen <= warmupFrames) return;
      const id = String(sample.frameId), now = sample.timestampMs;
      if (!Number.isFinite(now) || (previous && now <= previous.timestampMs)) {
        fail(new Error('Non-monotonic renderer frame clock'));return;
      }
      origin ??= now;
      if (previous) {
        const frameId = String(previous.frameId);
        const query = collector.records.findLast(record=>record.frameId === frameId);
        frames.push({frameId,startMs:previous.timestampMs-origin,intervalMs:now-previous.timestampMs,
          foreground:previous.foreground});
        schedule.push({frameId,queryId:query?.queryId ?? `missing-${frameId}`});
        samples.push(previous);
      }
      previous = {...structuredClone(sample),foreground:isForeground()};
      if (frames.length >= measuredFrames && now-origin >= durationMs) {
        stopping = true;unsubscribe();
        if (viewer.gpuTimer === timer) viewer.gpuTimer = null;
        drain(performance.now()+drainMs);
      }
    });
    signal?.addEventListener('abort',abort,{once:true});
    watchdog = setTimeout(()=>fail(new Error('Capture watchdog expired')),timeoutMs);
  });
}
