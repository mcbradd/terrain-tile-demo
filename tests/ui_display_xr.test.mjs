import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {test} from 'node:test';
import {createRouteCodec} from '../viewer/src/ui/routes.js';
import {createUiReducer, createUiState} from '../viewer/src/ui/state.js';
import {ADDITIVE_TONE_MAP, B4_DISPLAY_IDENTITY, DISPLAY_RECIPES, compositePreview, displayTreatment,
  generateDisplayBackdrop, linearToSrgb, srgbToLinear} from '../viewer/src/ui/display/recipes.js';
import {createXrSessionController} from '../viewer/src/ui/display/xr-session.js';
import {bindXrSelect, describeXrInputs, xrSelectTarget} from '../viewer/src/ui/display/xr-input.js';
import {angularSizeMetres, hitSpatialTarget, visibleSpatialLabels, xrSlateLayout} from '../viewer/src/ui/display/xr-slate-layout.js';
import {createXrTools} from '../viewer/src/ui/display/xr-tools.js';

const deferred = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return {promise, resolve};
};

class FixtureSession extends EventTarget {
  endCalls = 0;
  spaces = [];
  inputSources = [];
  interactionMode = 'world-space';
  reference = new EventTarget();
  constructor(blend, {floor = false, local = true} = {}) {
    super();
    this.environmentBlendMode = blend;
    this.floor = floor;
    this.local = local;
  }
  async requestReferenceSpace(type) {
    this.spaces.push(type);
    if (type === 'local-floor' ? this.floor : this.local) return this.reference;
    throw new Error('Unavailable space');
  }
  async end() { this.endCalls += 1; this.lose(); }
  lose() { this.dispatchEvent(new Event('end')); }
  setSources(sources) {
    this.inputSources = sources;
    this.dispatchEvent(new Event('inputsourceschange'));
  }
}

function uiFixture() {
  const url = new URL('https://example.test/demo/?preview=optical-additive');
  const routes = createRouteCodec({baseUrl:new URL(".", url), defaultAoi:'alpha', places:{alpha:{profiles:['desktop'], defaultProfile:'desktop'}}});
  const reduce = createUiReducer(routes);
  let state = createUiState(routes, url.href);
  const actions = [];
  const dispatch = action => { actions.push(action); state = reduce(state, action); };
  const one = {id:'test-1', origin:'public'};
  const two = {id:'test-2', origin:'public'};
  dispatch({type:'content/commit', generation:1, version:1, aoi:'alpha', contentProfile:'desktop',
    coverage:'settled', activeSurfaceId:'alpha-1', items:[one,two]});
  dispatch({type:'selection/change', item:one});
  dispatch({type:'display/preview', value:'optical-additive'});
  dispatch({type:'input/change', capabilities:{keyboard:true,finePointer:true}});
  return {getState:() => state, dispatch, one, two, actions};
}

test('four preview recipes leave runtime authoritative and use deterministic linear backdrop composition', () => {
  assert.equal(DISPLAY_RECIPES.length, 4);
  for (const recipe of DISPLAY_RECIPES) {
    const result = displayTreatment({displayPreview:recipe.id, actualSessionBlend:null});
    assert.strictEqual(result.recipe, recipe);
    assert.equal(result.source, 'preview');
  }
  const runtimeOpaque = displayTreatment({displayPreview:'optical-additive', actualSessionBlend:'opaque'}, 'bright');
  assert.equal(runtimeOpaque.source, 'runtime');
  assert.equal(runtimeOpaque.backdrop, null);
  assert.equal(runtimeOpaque.treatment.slateFill, 1);
  assert.equal(displayTreatment({displayPreview:'flat-opaque',actualSessionBlend:'alpha-blend'}).treatment.clearAlpha, 0);
  assert.equal(displayTreatment({displayPreview:'video-passthrough',actualSessionBlend:'additive'}).treatment.slateFill, 0);
  assert.throws(() => displayTreatment({actualSessionBlend:'night-vision'}), /Unknown runtime blend/);
  const background = [0.2, 0.4, 0.6];
  assert.deepEqual(compositePreview([0,0,0,0], background, 'additive'), background.map(linearToSrgb));
  assert.deepEqual(compositePreview([0.1,0.1,0.1,0], background, 'alpha-blend'), background.map(linearToSrgb));
  const translucent = compositePreview([0.4,0.6,0.8,0.5], background, 'alpha-blend');
  assert.deepEqual(translucent, compositePreview([0.2,0.3,0.4,0.5], background, 'alpha-blend', {premultiplied:true}));
  assert.ok(Math.abs(compositePreview([0.1,0,0,1], background, 'additive')[0] - linearToSrgb(0.3)) < 1e-15);
  assert.equal(srgbToLinear(0), 0);
  assert.ok(Math.abs(srgbToLinear(linearToSrgb(0.18)) - 0.18) < 1e-10);
  assert.throws(() => compositePreview([0,0,NaN,1], background,'additive'), /finite/);
  const hash = backdrop => createHash('sha256').update(backdrop.bytes).digest('hex');
  const ids = ['dim','bright','high-contrast'];
  const hashes = ids.map(id => hash(generateDisplayBackdrop(id, 72, 36)));
  assert.equal(new Set(hashes).size, 3);
  for (const id of ids) {
    const {bytes} = generateDisplayBackdrop(id, 72, 36);
    const levels = new Set();
    for (let offset = 0; offset < bytes.length; offset += 4) {
      const [r,g,b,a] = bytes.subarray(offset, offset + 4);
      assert.ok(r === g && g === b && a === 255);
      levels.add(r);
    }
    assert.equal(levels.size, 4);
    const cell = (x,y) => bytes[(y * 72 + x) * 4];
    assert.equal(new Set([cell(0,0),cell(6,0),cell(0,6),cell(6,6)]).size, 4);
    assert.equal(cell(0,0),cell(12,12));
  }
  assert.deepEqual(hashes, ids.map(id => hash(generateDisplayBackdrop(id, 72, 36))));
  assert.equal(B4_DISPLAY_IDENTITY.backdropRevision, generateDisplayBackdrop(B4_DISPLAY_IDENTITY.backdrop).revision);
  assert.equal(B4_DISPLAY_IDENTITY.toneMap, ADDITIVE_TONE_MAP);
});

test('XR probes have no entry side effect, report unavailable/no-permission paths with retry', async () => {
  const app = uiFixture();
  let requests = 0;
  const xr = {isSessionSupported:async mode => mode === 'immersive-vr', requestSession() {
    requests += 1;
    throw new DOMException('denied', 'NotAllowedError');
  }};
  const controller = createXrSessionController({...app,xr,attach:() => {assert.fail('Denied session attaches');}});
  assert.equal(controller.getStatus().phase, 'idle');
  assert.equal(await controller.enter('immersive-vr'), false);
  assert.equal((await controller.probe()).available['immersive-ar'], false);
  assert.equal(requests, 0);
  assert.equal(await controller.enter('immersive-ar'), false);
  const entered = controller.enter('immersive-vr');
  assert.equal(requests, 1);
  assert.equal(await entered, false);
  assert.equal(controller.getStatus().phase, 'failed');
  assert.match(controller.getStatus().message, /denied/);
  assert.equal(app.getState().displayPreview, 'optical-additive');
  assert.equal(app.getState().focusRequest.target, 'xr-entry');
  assert.equal(app.getState().selectedItem.id, app.one.id);
  assert.equal((await controller.probe()).phase, 'idle');
  const missing = createXrSessionController({...app,xr:null,attach() {}});
  assert.equal((await missing.probe()).phase, 'unsupported');
});

test('active blends drive actual composition, recenter, input-drop and one teardown per session', async () => {
  const app = uiFixture();
  const original = app.getState();
  const blends = ['opaque', 'alpha-blend', 'additive'];
  const sessions = blends.map((blend, i) => new FixtureSession(blend, {floor:i === 0}));
  const calls = [];
  let teardown = 0;
  let attaches = 0;
  let recenters = 0;
  let resets = 0;
  let requested = 0;
  const controller = createXrSessionController({...app,
    xr:{isSessionSupported:async () => true, requestSession(mode, options) {
      calls.push({mode,options});
      return Promise.resolve(sessions[requested++]);
    }},
    desktopInputs:() => original.inputCapabilities,
    attach({referenceSpace, referenceSpaceType, session, treatment, onCleanup, signal}) {
      attaches += 1;
      assert.equal(signal.aborted, false);
      assert.equal(referenceSpace, session.reference);
      assert.equal(referenceSpaceType, session.floor ? 'local-floor' : 'local');
      assert.equal(treatment.blend, session.environmentBlendMode);
      onCleanup(() => { assert.equal(signal.aborted,true); teardown += 1; });
      return {recenter() { recenters += 1; }, referenceReset() { resets += 1; }};
    },
  });
  await controller.probe();
  for (const [i, session] of sessions.entries()) {
    const start = controller.enter(i ? 'immersive-ar' : 'immersive-vr');
    assert.equal(controller.getStatus().phase,'requesting');
    assert.equal(await controller.enter('immersive-vr'), false);
    assert.equal(await start, true);
    assert.equal(controller.getStatus().phase,'active');
    assert.equal(app.getState().actualSessionBlend, blends[i]);
    assert.equal(app.getState().displayPreview, 'optical-additive');
    assert.equal(app.getState().layoutClass, 'spatial');
    assert.equal(app.getState().renderedContext, original.renderedContext);
    session.setSources([{targetRayMode:'tracked-pointer', hand:new Map()}]);
    assert.equal(app.getState().inputCapabilities.hand, true);
    session.setSources([{targetRayMode:'gaze'}]);
    assert.equal(app.getState().inputCapabilities.hand, false);
    assert.match(controller.getStatus().inputs.fallback, /runtime’s exit/);
    session.reference.dispatchEvent(new Event('reset'));
    assert.match(controller.getStatus().message, /origin changed/);
    assert.equal(controller.recenter(), true);
    app.dispatch({type:'selection/change', item:app.two});
    if (i === 1) session.lose();
    await controller.exit();
    assert.equal(controller.getStatus().phase, i === 1 ? 'failed' : 'idle');
    assert.equal(session.endCalls, i === 1 ? 0 : 1);
    assert.equal(app.getState().actualSessionBlend, null);
    assert.equal(app.getState().layoutClass, original.layoutClass);
    assert.deepEqual(app.getState().inputCapabilities, original.inputCapabilities);
    assert.equal(app.getState().selectedItem.id, app.one.id);
    assert.equal(app.getState().displayPreview, 'optical-additive');
  }
  assert.deepEqual([attaches,teardown,recenters,resets], [3,3,3,3]);
  assert.equal(calls.length, 3);
  await controller.destroy();
});

test('missing references, unknown blends, late acceptance and in-flight attachment recover', async () => {
  const app = uiFixture();
  const bad = new FixtureSession('opaque', {local:false});
  const unknown = new FixtureSession('unknown');
  const obsolete = new FixtureSession('opaque');
  const stale = deferred();
  const attaching = new FixtureSession('additive');
  const blocked = deferred();
  const began = deferred();
  const last = new FixtureSession('opaque');
  const responses = [Promise.resolve(bad), Promise.resolve(unknown), stale.promise,
    Promise.resolve(attaching), Promise.resolve(last)];
  let attachCount = 0;
  let disposeCount = 0;
  const controller = createXrSessionController({...app,
    xr:{isSessionSupported:async () => true, requestSession:() => responses.shift()},
    attach({session,onCleanup}) {
      attachCount += 1;
      onCleanup(() => { disposeCount += 1; });
      if (session === attaching) { began.resolve(); return blocked.promise; }
      throw new Error('render target setup');
    },
  });
  await controller.probe();
  assert.equal(await controller.enter('immersive-ar'), false);
  assert.match(controller.getStatus().message, /stable local reference/);
  assert.equal(await controller.enter('immersive-ar'), false);
  assert.match(controller.getStatus().message, /did not report/);
  assert.deepEqual([bad.endCalls,unknown.endCalls,attachCount], [1,1,0]);

  const pending = controller.enter('immersive-ar');
  await controller.exit();
  const activeAttempt = controller.enter('immersive-ar');
  await began.promise;
  stale.resolve(obsolete);
  assert.equal(await pending,false);
  assert.equal(obsolete.endCalls,1);
  attaching.lose();
  const ending = controller.exit();
  assert.equal(controller.getStatus().phase,'ending');
  assert.equal(await controller.enter('immersive-ar'), false);
  blocked.resolve({dispose() { disposeCount += 1; }});
  assert.equal(await activeAttempt,false);
  await ending;
  assert.equal(attaching.endCalls,0);
  assert.equal(disposeCount,2);
  assert.equal(await controller.enter('immersive-vr'),false);
  assert.match(controller.getStatus().message,/renderer could not attach/);
  assert.equal(disposeCount,3);
  assert.equal(last.endCalls,1);
  assert.equal(app.getState().sessionId,null);
});

test('XR deliberate select binds only current sources and resolves ray and hand poses', () => {
  const ray = {targetRayMode:'tracked-pointer', targetRaySpace:{}};
  const hand = {targetRayMode:'tracked-pointer', targetRaySpace:{}, hand:new Map([['index-finger-tip',{}]])};
  const gaze = {targetRayMode:'gaze', targetRaySpace:{}};
  const session = new FixtureSession('additive');
  session.inputSources = [gaze,ray,hand];
  const frame = {getPose:() => ({transform:{position:{x:0,y:1.6,z:0}, orientation:{x:0,y:0,z:0,w:1}}}),
    getJointPose:() => ({transform:{position:{x:1,y:2,z:3}}})};
  const fired = [];
  const stop = new AbortController();
  const emit = (type, source) => session.dispatchEvent(Object.assign(new Event(type), {inputSource:source,frame}));
  bindXrSelect({session,referenceSpace:session.reference,signal:stop.signal,select:target => fired.push(target)});
  emit('selectstart',ray);
  emit('select',gaze);
  emit('select',ray);
  emit('select',hand);
  assert.equal(fired.length,2);
  assert.equal(fired[0].kind,'ray');
  assert.deepEqual(fired[0].ray.origin,[0,1.6,0]);
  assert.equal(fired[0].ray.direction[2],-1);
  assert.deepEqual(fired[1].direct,[1,2,3]);
  assert.equal(xrSelectTarget({type:'select',inputSource:ray,frame:{}},session.reference),null);
  session.setSources([ray]);
  emit('select',hand);
  stop.abort();
  emit('select',ray);
  assert.equal(fired.length,2);
  const desk = {finePointer:true,keyboard:true};
  assert.deepEqual(describeXrInputs([gaze],desk,true).labels,['Keyboard controls','Pointer controls']);
  assert.deepEqual(describeXrInputs([gaze],desk,false).labels,[]);
});

test('slate geometry uses angular design targets and shares actions with the item and layer lists', () => {
  const app = uiFixture();
  let depth, exits;
  const tools = createXrTools({...app,recenter:() => {},exit:() => {exits = true;},setDepth:value => {depth = value;}});
  assert.ok(Math.abs(angularSizeMetres(1.5,0.7) - 0.018326) < 1e-5);
  for (const distance of [1.25,1.5,1.75,2]) {
    const layout = xrSlateLayout(tools.read().actions,distance);
    for (const rect of layout.targets) {
      assert.ok(rect.height >= angularSizeMetres(distance,2));
      assert.ok(rect.width >= angularSizeMetres(distance,2));
      assert.equal(hitSpatialTarget(layout,rect.left + rect.width/2,rect.top + rect.height/2),rect.id);
      assert.equal(hitSpatialTarget(layout,rect.left + rect.width,rect.top + rect.height/2),null);
    }
  }
  assert.equal(tools.activate('farther'),true);
  assert.equal(depth,1.75);
  tools.activate('nearer');
  tools.activate('nearer');
  assert.equal(depth,1.25);
  assert.equal(tools.activate('nearer'),false);
  tools.activate('items');
  assert.equal(tools.activate('next-item'),true);
  assert.equal(app.getState().selectedItem.id,app.two.id);
  tools.activate('tools');
  tools.activate('layers');
  tools.activate('contours');
  assert.equal(app.getState().overlays.contours,false);
  tools.activate('exit');
  assert.equal(exits,true);
});

test('stereo label culling prioritizes selection, enforces cap, and checks both eyes and occlusion', () => {
  const viewport = {left:0,right:1,top:0,bottom:1};
  const box = (x,y=0.2) => ({x,y,width:0.05,height:0.05});
  const candidate = (id,x,extra) => ({id,rects:[box(x),box(x+0.01)],...extra});
  const items = [
    candidate('selected',0.1,{selected:true}), candidate('collision',0.11), candidate('occluded',0.2,{occluded:true}),
    candidate('outside-right-eye',0.8,{rects:[box(0.8),box(0.99)]}),
    ...Array.from({length:8}, (_,i) => candidate('candidate-'+i, 0.21 + i*0.08)),
  ];
  const result = visibleSpatialLabels(items,[viewport,viewport]).map(item => item.id);
  assert.deepEqual(result,['selected',...Array.from({length:6},(_,i) => 'candidate-'+i)]);
});
