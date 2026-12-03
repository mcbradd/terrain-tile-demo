import {createQueryCollector, expectedQueryId} from './queries.mjs';

const foreground = () => globalThis.document?.visibilityState === 'visible' && document.hasFocus();
const matchFields = (actual, expected) =>
  Object.entries(expected).every(([key, value]) => actual?.[key] === value);

function matchesSurface(sample, expected) {
  return sample.mode === 'scene' && sample.activeSurfaceId === expected.activeSurfaceId &&
    matchFields(sample.context, expected.context) && matchFields(sample.drawingBuffer, expected.drawingBuffer);
}

export function referenceWatchdogMs(durationMs, {warmupFrames=60, measuredFrames=600, refreshHz=60}={}) {
  return Math.ceil(warmupFrames / refreshHz * 1000 + Math.max(durationMs, measuredFrames / refreshHz * 1000)) + 60_000;
}

// Explicit invocation only. Returns raw observations; never certifies its own environment.
export function captureSession(viewer, {environment, expected, warmupFrames = 60, measuredFrames = 600,
  durationMs = 0, drainMs = 2000, timeoutMs = 420000, signal,
  isForeground = foreground, visibilityTarget = globalThis.document, focusTarget = globalThis.window} = {}) {
  if (!viewer?.observeFrames || viewer.gpuTimer || !Number.isInteger(warmupFrames) || warmupFrames < 60 ||
      !Number.isInteger(measuredFrames) || measuredFrames < 600 ||
      ![durationMs,drainMs,timeoutMs].every(Number.isFinite) || durationMs < 0 || drainMs < 0 || timeoutMs <= 0)
    throw new Error('Invalid capture configuration or occupied timer');
  signal?.throwIfAborted();
  const collector = createQueryCollector(viewer.renderer.getContext());
  const frames = [], samples = [], schedule = [];
  let seen = 0, lastFrameId = null, previous = null, origin = null, visibilityEpoch = 0;
  let stopping = false, settled = false, unsubscribe, terminalSample;
  return new Promise((resolve,reject) => {
    let watchdog, drainTimer;
    const visibilityChanged = () => {visibilityEpoch++;};
    const timer = {
      begin: () => {
        try {collector.begin(String(viewer.frameId));} catch (error) {
          finish('gpu_query_issue_failed', error);
        }
      },
      end: () => {
        try {collector.end();} catch (error) {finish('gpu_query_end_failed', error);}
      },
    };

    function detachFrame() {
      const detach = unsubscribe;
      unsubscribe = null;
      if (viewer.gpuTimer === timer) viewer.gpuTimer = null;
      detach?.();
    }

    function finish(code, cause) {
      if (settled) return;
      stopping = settled = true;
      clearTimeout(watchdog);
      clearTimeout(drainTimer);
      const cleanupErrors = [];
      for (const clean of [
        detachFrame,
        () => signal?.removeEventListener('abort', abort),
        () => visibilityTarget?.removeEventListener('visibilitychange', visibilityChanged),
        () => focusTarget?.removeEventListener('blur', visibilityChanged),
        () => collector.dispose(code ? 'capture_aborted' : 'drain_timeout'),
      ]) {
        try {clean();} catch (error) {cleanupErrors.push(String(error?.message ?? error));}
      }
      const queryMap = new Map(collector.records.map(record=>[record.frameId,record]));
      for (const frame of frames) Object.assign(frame, queryMap.get(frame.frameId) ?? {gpuStatus:'missing'});
      const capture = {trace:{environment,warmupFrames,frames,schedule},samples,expected,
        terminalSample,seenFrames:seen,queryRecords:collector.records};
      if (code || cleanupErrors.length) {
        const error = Object.assign(new Error(String(cause?.message ?? cause ?? 'Capture cleanup failed')), {
          code:code ?? 'cleanup_failed',capture,cleanupErrors,
        });
        reject(error);
      } else resolve(capture);
    }

    function abort() {finish('aborted', signal.reason ?? 'Capture aborted');}

    function drain(deadline) {
      try {
        collector.poll();
        if (!collector.pendingCount || performance.now() >= deadline) {finish();return;}
        drainTimer = setTimeout(()=>drain(deadline),10);
      } catch (error) {
        finish('gpu_query_drain_failed', error);
      }
    }

    function observe(sample) {
      if (stopping) return;
      seen++;
      try {
        terminalSample = {...structuredClone(sample),foreground:isForeground(),visibilityEpoch};
        const now = sample.timestampMs;
        if (!Number.isSafeInteger(sample.frameId) || (lastFrameId !== null && sample.frameId !== lastFrameId + 1)) {
          finish('frame_gap', 'Renderer did not announce every consecutive frame');return;
        }
        lastFrameId = sample.frameId;
        if (!Number.isFinite(now) || (previous && now <= previous.timestampMs)) {
          finish('frame_clock', 'Non-monotonic renderer frame clock');return;
        }
        if (expected && !matchesSurface(sample, expected)) {
          finish('frame_context_changed', 'The renderer frame differs from the planned surface or drawing buffer');return;
        }
        if (seen <= warmupFrames) return;
        origin ??= now;
        if (previous) {
          const frameId = String(previous.frameId);
          frames.push({frameId,startMs:previous.timestampMs-origin,intervalMs:now-previous.timestampMs,
            foreground:previous.foreground && terminalSample.foreground &&
              previous.visibilityEpoch === terminalSample.visibilityEpoch});
          schedule.push({frameId,queryId:expectedQueryId(frameId)});
          samples.push(previous);
        }
        previous = terminalSample;
        if (frames.length >= measuredFrames && now-origin >= durationMs) {
          stopping = true;
          detachFrame();
          drain(performance.now()+drainMs);
        }
      } catch (error) {
        finish('frame_observation_failed', error);
      }
    }

    try {
      unsubscribe = viewer.observeFrames(observe);
      viewer.gpuTimer = timer;
      signal?.addEventListener('abort',abort,{once:true});
      visibilityTarget?.addEventListener('visibilitychange',visibilityChanged);
      focusTarget?.addEventListener('blur',visibilityChanged);
      watchdog = setTimeout(()=>finish('watchdog_expired', 'Capture watchdog expired'),timeoutMs);
    } catch (error) {
      finish('capture_setup_failed', error);
    }
  });
}
