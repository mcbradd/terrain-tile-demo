import { displayTreatment, SESSION_BLEND_MODES } from './recipes.js';
import { describeXrInputs } from './xr-input.js';

export const XR_MODES = Object.freeze([
  Object.freeze({id:'immersive-vr', label:'Enter immersive VR'}),
  Object.freeze({id:'immersive-ar', label:'Enter immersive AR'}),
]);

const MODE_IDS = XR_MODES.map(mode => mode.id);
let sessionSequence = 0;

function failureText(error) {
  if (error?.name === 'NotAllowedError' || error?.name === 'SecurityError') {
    return 'The browser denied immersive access. You can keep using the desktop view or try again.';
  }
  if (error?.name === 'NotSupportedError') return 'The runtime could not start this mode. The desktop view is available.';
  return 'Immersive setup failed. The desktop view is available.';
}

async function getReferenceSpace(session, signal) {
  for (const type of ['local-floor', 'local']) {
    if (signal.aborted) return null;
    try {
      const space = await session.requestReferenceSpace(type);
      if (space) return {space, type};
    } catch { /* Continue to the session's stable local origin. */ }
  }
  return null;
}

export function createXrSessionController({
  xr = globalThis.navigator?.xr, getState, dispatch, attach, desktopInputs,
  overlayRoot, restoreSelection = action => dispatch(action),
} = {}) {
  if (![getState, dispatch, attach].every(callback => typeof callback === 'function')) {
    throw new TypeError('XR needs the shared state and a renderer attachment');
  }
  let current = null;
  let destroyed = false;
  let probeEpoch = 0;
  let snapshot = Object.freeze({phase:'idle', available:Object.freeze({}), mode:null, blend:null, referenceSpace:null,
    interactionMode:null, domOverlay:false, inputs:null, message:'', recenterAvailable:false});
  const listeners = new Set();

  function publish(update) {
    snapshot = Object.freeze({...snapshot, ...update});
    for (const listener of listeners) listener(snapshot);
  }

  async function probe() {
    if (current || destroyed) return snapshot;
    const epoch = ++probeEpoch;
    if (typeof xr?.isSessionSupported !== 'function' || typeof xr?.requestSession !== 'function') {
      publish({phase:'unsupported', available:Object.freeze({}),
        message:'Check complete: VR and AR unavailable. This browser or context does not provide WebXR.'});
      return snapshot;
    }

    publish({phase:'checking', message:'Checking immersive support…'});
    const results = await Promise.allSettled(MODE_IDS.map(async mode => [mode, await xr.isSessionSupported(mode)]));
    if (epoch !== probeEpoch || current || destroyed) return snapshot;
    const available = Object.freeze(Object.fromEntries(results.filter(item => item.status === 'fulfilled')
      .map(item => [item.value[0], item.value[1] === true])));
    const supported = MODE_IDS.some(mode => available[mode]);
    const probeFailed = results.some(result => result.status === 'rejected');
    publish({available, phase:supported ? 'idle' : probeFailed ? 'failed' : 'unsupported',
      message:supported ? 'Check complete: immersive view is available. Choose an Enter button below.' : probeFailed ? 'The browser did not confirm immersive support. Check again to retry.' :
        'Check complete: VR and AR unavailable. No compatible immersive device was reported.'});
    return snapshot;
  }

  function baseInputs(record) {
    return {...(desktopInputs?.() ?? record.desktop.inputCapabilities)};
  }

  function publishInputs(record) {
    const inputs = describeXrInputs(record.session.inputSources, baseInputs(record), !!record.session.domOverlayState);
    dispatch({type:'input/change', capabilities:inputs.capabilities});
    publish({inputs});
  }

  function finish(record, {endSession = true, message = ''} = {}) {
    if (record.done) return record.done;
    record.done = Promise.resolve().then(async () => {
      let cleanupFailed = false;
      if (endSession && record.session) {
        try { await record.session.end(); } catch { /* The runtime may have ended independently. */ }
      }
      await record.attachment;
      for (const dispose of record.cleanups.reverse()) {
        try { await dispose(); } catch { cleanupFailed = true; }
      }
      if (current !== record) return snapshot;
      current = null;
      const live = getState();
      if (record.published) {
        dispatch({type:'session/end', sessionId:record.id});
        if (live.renderedContext?.generation === record.desktop.renderedContext?.generation &&
            live.aoi === record.desktop.aoi && live.taskRoute === record.desktop.taskRoute &&
            live.selectedItem !== record.desktop.selectedItem) {
          restoreSelection({type:'selection/change', item:record.desktop.selectedItem});
        }
        dispatch({type:'layout/change', value:record.desktop.layoutClass});
        dispatch({type:'input/change', capabilities:baseInputs(record)});
      }
      const error = message || (cleanupFailed ? 'Immersive cleanup reported an error. The desktop view is available.' : '');
      publish({phase:error ? 'failed' : 'idle', mode:null, blend:null, referenceSpace:null,
        interactionMode:null, domOverlay:false, inputs:null, message:error, recenterAvailable:false});
      if (!destroyed) dispatch({type:'focus/request', target:'xr-entry'});
      return snapshot;
    });
    record.controller.abort();
    publish({phase:'ending', message:'Leaving immersive view…'});
    return record.done;
  }

  async function accept(record, request) {
    try {
      const session = await request;
      if (record.controller.signal.aborted || current !== record || destroyed) {
        try { await session.end(); } catch { /* Session was already lost. */ }
        return false;
      }
      record.session = session;
      const signal = record.controller.signal;
      session.addEventListener('end', () => {
        finish(record, {endSession:false, message:'The runtime ended the immersive session. The desktop view is available.'});
      }, {signal, once:true});

      const blend = session.environmentBlendMode;
      if (!SESSION_BLEND_MODES.includes(blend)) {
        await finish(record, {message:'The runtime did not report a supported display blend. The desktop view is available.'});
        return false;
      }
      const reference = await getReferenceSpace(session, signal);
      if (signal.aborted) return false;
      if (!reference) {
        await finish(record, {message:'The runtime did not provide a stable local reference space.'});
        return false;
      }

      const treatment = displayTreatment({actualSessionBlend:blend}).treatment;
      const onCleanup = callback => {
        if (typeof callback !== 'function') throw new TypeError('XR cleanup must be callable');
        record.cleanups.push(callback);
      };
      let attachmentError;
      record.attachment = Promise.resolve().then(async () => {
        if (signal.aborted) return;
        try {
          record.receipt = await attach({session, referenceSpace:reference.space, referenceSpaceType:reference.type,
            treatment, signal, onCleanup, mode:record.mode});
          if (typeof record.receipt?.dispose === 'function') onCleanup(() => record.receipt.dispose());
        } catch (error) { attachmentError = error; }
      });
      await record.attachment;
      if (signal.aborted) return false;
      if (attachmentError || !record.receipt) {
        await finish(record, {message:'The renderer could not attach the immersive session. The desktop view is available.'});
        return false;
      }

      session.addEventListener('inputsourceschange', () => publishInputs(record), {signal});
      reference.space.addEventListener?.('reset', () => {
        record.receipt.referenceReset?.();
        publish({message:'The tracking origin changed. Use Recenter to restore the table position.'});
      }, {signal});
      record.published = true;
      dispatch({type:'session/start', sessionId:record.id, blend});
      dispatch({type:'layout/change', value:'spatial'});
      publish({phase:'active', mode:record.mode, blend, referenceSpace:reference.type,
        interactionMode:['screen-space', 'world-space'].includes(session.interactionMode) ? session.interactionMode : null,
        domOverlay:!!session.domOverlayState, message:'', recenterAvailable:typeof record.receipt.recenter === 'function'});
      publishInputs(record);
      return true;
    } catch (error) {
      if (!record.controller.signal.aborted) await finish(record, {message:failureText(error)});
      return false;
    }
  }

  function enter(mode) {
    if (current || destroyed || snapshot.available[mode] !== true) return Promise.resolve(false);
    const record = {id:'xr-' + (++sessionSequence), mode, desktop:getState(), controller:new AbortController(),
      cleanups:[], session:null, attachment:null, receipt:null, done:null, published:false};
    current = record;
    ++probeEpoch;
    publish({phase:'requesting', mode, message:'Waiting for the runtime to start…'});
    const options = {optionalFeatures:['local-floor', 'hand-tracking']};
    if (overlayRoot) {
      options.optionalFeatures.push('dom-overlay');
      options.domOverlay = {root:overlayRoot};
    }
    // Deliberately called in the button/keyboard event stack, before any await.
    try { return accept(record, xr.requestSession(mode, options)); }
    catch (error) { return accept(record, Promise.reject(error)); }
  }

  return Object.freeze({
    probe, enter, getStatus:() => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      listener(snapshot);
      return () => listeners.delete(listener);
    },
    exit() { return current ? finish(current) : Promise.resolve(snapshot); },
    recenter() {
      if (snapshot.phase !== 'active' || !snapshot.recenterAvailable) return false;
      current.receipt.recenter();
      if (snapshot.message) publish({message:''});
      return true;
    },
    async destroy() {
      destroyed = true;
      ++probeEpoch;
      listeners.clear();
      if (current) await finish(current);
    },
  });
}
