import {captureSession} from '../../../tools/capture/performance/session.mjs';
import {createResourceInventory} from '../resource_inventory.js';

function firstFrame(viewer,signal) {
  signal.throwIfAborted();
  return new Promise((resolve,reject) => {
    const stop = () => {
      clearTimeout(timeout);
      unsubscribe();
      signal.removeEventListener('abort',abort);
    };
    const abort = () => {stop();reject(signal.reason);};
    const timeout = setTimeout(() => {stop();reject(new Error('No usable Scene frame arrived'));},6000);
    const unsubscribe = viewer.observeFrames(frame => {
      if (frame.mode !== 'scene' || frame.context.coverage !== 'settled' || !frame.activeSurfaceId) return;
      stop();
      resolve(frame);
    });
    signal.addEventListener('abort',abort,{once:true});
  });
}

async function currentContent(base,signal) {
  try {
    const response = await fetch(new URL('content-manifest.json',base),{signal,mode:'same-origin'});
    if (!response.ok) return null;
    const text = await response.text();
    if (text.length > 4*1024*1024) return null;
    const manifest = JSON.parse(text);
    return manifest?.kind === 'content' && /^[a-f0-9]{64}$/.test(manifest.content_id) ? manifest.content_id : null;
  } catch (error) {
    if (signal.aborted) throw error;
    return null;
  }
}

function deviceDescription(gl) {
  const extension = gl.getExtension('WEBGL_debug_renderer_info');
  const renderer = gl.getParameter(extension?.UNMASKED_RENDERER_WEBGL ?? gl.RENDERER);
  return {browser:navigator.userAgent,renderer:String(renderer ?? 'unavailable'),
    rendererNameSource:extension ? 'WebGL unmasked renderer string' : 'WebGL renderer string',
    gpuTimerSupported:!!gl.getExtension('EXT_disjoint_timer_query_webgl2')};
}

function matchesCamera(from,to) {
  return Object.entries(from).every(([key,numbers]) =>
    Array.isArray(to?.[key]) && numbers.length === to[key].length &&
    numbers.every((value,i) => Math.abs(value-to[key][i]) <= 1e-10));
}

// Visitor captures use the actual active renderer without pinning or changing
// terrain, overlays or camera. The exported scope deliberately differs from the
// machine-qualified reference capture and makes no reference threshold verdict.
export async function captureVisitorBenchmark(viewer,{projectBase,signal,onProgress} = {}) {
  const run = new AbortController();
  const stop = () => run.abort(signal.reason);
  signal.throwIfAborted();
  signal.addEventListener('abort',stop,{once:true});
  const interrupted = () => {
    if (document.visibilityState !== 'visible' || !document.hasFocus()) {
      run.abort(new Error('Keep the Scene tab visible and focused during capture.'));
    }
  };
  document.addEventListener('visibilitychange',interrupted);
  window.addEventListener('blur',interrupted);
  let collector;
  try {
    if (viewer.gpuTimer || viewer.resourceCapture) throw new Error('The renderer is already capturing');
    interrupted();
    const contentId = await currentContent(projectBase,run.signal);
    const first = await firstFrame(viewer,run.signal);
    if (first.effective.debug !== 'none' || first.effective.actualSessionBlend) {
      throw new Error('Use the ordinary flat Scene renderer for a local benchmark.');
    }
    const expected = {activeSurfaceId:first.activeSurfaceId,context:first.context,drawingBuffer:first.drawingBuffer};
    const hardware = deviceDescription(viewer.renderer.getContext());
    const environment = {...hardware,device:hardware.renderer,viewport:first.viewport,
      width:first.drawingBuffer.width,height:first.drawingBuffer.height,dpr:first.drawingBuffer.dpr,
      drawingBuffer:first.drawingBuffer,referenceQualified:false};
    const effective = JSON.stringify(first.effective);
    let observations = 0;
    let endingResources = null;
    if (viewer.gpuTimer || viewer.resourceCapture) throw new Error('The renderer is already capturing');
    collector = createResourceInventory();
    viewer.resourceCapture = collector;
    const facade = {
      renderer:viewer.renderer,
      get frameId() {return viewer.frameId;},
      get gpuTimer() {return viewer.gpuTimer;},
      set gpuTimer(value) {viewer.gpuTimer=value;},
      observeFrames(handler) {
        return viewer.observeFrames(sample => {
          if (!matchesCamera(first.camera,sample.camera) || JSON.stringify(sample.effective) !== effective ||
              JSON.stringify(sample.viewport) !== JSON.stringify(first.viewport)) {
            run.abort(new Error('The camera, overlays or viewport changed during capture.'));
            return;
          }
          const {resources,...frame} = sample;
          if (resources) endingResources = resources;
          handler({...frame,resourceCounts:resources?.counts ?? null});
          observations += 1;
          if (observations % 30 === 0) onProgress?.({warmup:Math.min(60,observations),measured:Math.max(0,Math.min(600,observations-61))});
        });
      },
    };
    const captured = await captureSession(facade,{environment,expected,warmupFrames:60,measuredFrames:600,signal:run.signal,
      timeoutMs:90000});
    return {schema:1,kind:'visitor-local-renderer-capture',scope:'visitor-local',referenceQualified:false,
      contentId,contentIdentity:contentId ? 'published content manifest' : 'unavailable',
      workload:{id:'current-scene-static',effective:first.effective,camera:first.camera},
      surface:viewer.committedSurface,environment,capture:captured,resources:endingResources,
      capturedAt:new Date().toISOString()};
  } finally {
    signal.removeEventListener('abort',stop);
    document.removeEventListener('visibilitychange',interrupted);
    window.removeEventListener('blur',interrupted);
    if (collector) {
      if (viewer.resourceCapture === collector) viewer.resourceCapture = null;
      collector.dispose();
    }
  }
}
