import {button,element,status} from './components/controls.js';

export function createLocalBenchmark({getState,beginScene,restoreRoute,run}) {
  let running;
  let saved;
  let result;
  let opener;
  const title = element('h2',{id:'wb-benchmark-title',tabindex:'-1'},'Local benchmark');
  const line = element('div',{role:'status'});
  const scope = element('p',{class:'wb-muted'},
    'Capture 600 frames from your current Scene after 60 warm-up frames. This local result has no reference-device verdict.');
  const start = button('Start capture',() => void capture(),{variant:'primary'});
  const cancel = button('Cancel capture',() => running?.controller.abort(new DOMException('Canceled','AbortError')),{hidden:true});
  const download = button('Download local JSON',save,{hidden:true});
  const close = button('Close benchmark',() => dismiss());
  const content = element('section',{class:'wb-guide wb-card wb-local-bench',hidden:true,
    'aria-labelledby':title.id},element('div',{class:'wb-guide-head'},title,close),scope,line,
    element('div',{class:'wb-guide-actions'},start,cancel,download));

  function currentAvailable() {
    const state = getState();
    return state.renderedContext?.coverage === 'settled' && state.contextRequest.status === 'ready' &&
      state.renderedContext.generation === state.contextRequest.generation && !state.sessionId;
  }

  function save() {
    if (!result) return;
    const url = URL.createObjectURL(new Blob([JSON.stringify(result,null,2)+'\n'],{type:'application/json'}));
    const a = element('a',{href:url,download:'terrain-visitor-benchmark.json'});
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url),1000);
  }

  async function capture() {
    if (running || !currentAvailable()) return;
    const initial = getState();
    saved = initial.taskRoute;
    const controller = new AbortController();
    const attempt = {controller,surface:initial.renderedContext.activeSurfaceId,
      requestGeneration:initial.contextRequest.generation,selectionEpoch:initial.selectionEpoch,restore:true,entering:true};
    running = attempt;
    result = null;
    download.hidden = true;
    start.disabled = true;
    cancel.hidden = false;
    line.replaceChildren(status('loading','Preparing the rendered Scene'));
    beginScene();
    attempt.entering = false;
    cancel.focus();
    try {
      result = await run({signal:controller.signal,onProgress(progress) {
        if (!controller.signal.aborted) line.replaceChildren(status('loading',
          `Warm-up ${progress.warmup}/60 · recorded ${progress.measured}/600 frames`));
      }});
      if (controller.signal.aborted) return;
      line.replaceChildren(status('success','Local capture ready',
        result.environment.gpuTimerSupported ? 'GPU timing support is recorded in the file.' : 'GPU timing unavailable in this browser.'));
      download.hidden = false;
    } catch (error) {
      line.replaceChildren(controller.signal.reason?.name === 'AbortError' ?
        status('neutral','Local capture canceled') :
        status('failure','Local capture unavailable',error.message));
    } finally {
      running = null;
      cancel.hidden = true;
      start.disabled = !currentAvailable();
      if (attempt.restore && saved) restoreRoute(saved);
      if (!content.hidden) (download.hidden ? start : download).focus();
      else restoreFocus();
    }
  }

  function restoreFocus() {
    const focus = opener?.isConnected ? opener : document.getElementById('wb-open-benchmark');
    if (!focus?.closest('[hidden]')) focus?.focus();
  }

  function dismiss() {
    if (content.hidden) return false;
    content.hidden = true;
    if (running) running.controller.abort(new DOMException('Canceled','AbortError'));
    else restoreFocus();
    return true;
  }

  return {element:content,dismiss,
    open(origin) {
      opener = origin;
      content.hidden = false;
      start.disabled = !currentAvailable() || !!running;
      if (!running && !currentAvailable()) line.replaceChildren(status('unavailable','Wait for the Scene to settle'));
      if (currentAvailable() && !running && !result) line.replaceChildren();
      title.focus();
    },
    update(state) {
      if (running) {
        const changed = state.contextRequest.generation !== running.requestGeneration ||
          state.renderedContext?.activeSurfaceId !== running.surface || state.selectionEpoch !== running.selectionEpoch ||
          state.sessionId || (!running.entering && state.taskRoute !== 'scene');
        if (changed) {
          running.restore = false;
          running.controller.abort(new Error('Scene context changed during capture.'));
        }
      } else if (!content.hidden) start.disabled = !currentAvailable();
    },
    dispose() {
      if (running) {
        running.restore = false;
        running.controller.abort(new DOMException('Disposed','AbortError'));
      }
    },
  };
}
