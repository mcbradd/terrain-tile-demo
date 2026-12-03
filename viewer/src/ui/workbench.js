import {button, checkRow, choices, element, selectField} from './components/controls.js';
import {createUiReducer, createUiState} from './state.js';
import {createSceneDiagnostics} from './scene/diagnostics.js';
import {createEvidenceStatus, createSelectionInspector} from './scene/inspector.js';
import {createSelectionAnnotation} from './scene/selection-annotation.js';
import {sceneLayout, unobscuredSceneRect} from './scene/layout.js';
import {createReplayPanel} from './scene/replay-panel.js';
import {createGuide} from './guide.js';
import {createLocalBenchmark} from './local-benchmark.js';

export const CONTENT_BUDGETS = [
  ['workstation', 'Workstation content budget'], ['integrated_laptop', 'Laptop content budget'],
  ['mobile_ar', 'Mobile AR content budget'],
];
const PREVIEWS = [['flat-opaque', 'Flat opaque'], ['opaque-xr', 'Opaque immersive XR preview'],
  ['video-passthrough', 'Video-passthrough preview'], ['optical-additive', 'Optical additive preview']];
const LAYERS = [['contours', 'Contours'], ['grid', 'Grid'], ['streams', 'Streams'], ['entities', 'Entities'], ['scatter', 'Scatter'], ['state', 'Replay marker']];
const NAV_LABELS = [['scene', 'Scene'], ['assets', 'Assets'], ['evidence', 'Evidence']];
const VIEW_KEYS = new Map([['ArrowLeft', 'left'], ['ArrowRight', 'right'], ['ArrowUp', 'up'],
  ['ArrowDown', 'down'], ['+', 'zoom-in'], ['-', 'zoom-out']]);

function defaultPage(task, label, body) {
  return element('section', {class: 'wb-route-page', 'aria-labelledby': `${task}-heading`},
    element('header', {}, element('h1', {id: `${task}-heading`, tabindex: -1}, label)), body);
}

/**
 * Mount the DOM adapter. loadContext(request, {signal, publish}) publishes ordered surface snapshots.
 * The renderer owns canvas input and must discard aborted requests before attaching renderer data.
 * resize(rect), fit(rect, {margin, deliberate, reducedMotion}), view(action), updateScene(state) and pick(point)
 * receive CSS-pixel geometry and stable identities. Usable canvas bounds exclude the shell and dock.
 */
export function mountWorkbench(root, {canvas, routes, places, bridge, address, history = null,
  name = 'Terrain workbench', compactName = name, sceneDescription = '', sourceLabel = '', extraPages = () => ({}),
  presentation,guideOptions,runBenchmark,displayHint = 'Preview · physical readability unmeasured'} = {}) {
  const reduce = createUiReducer(routes);
  const names = new Map(places);
  const budgets = new Map(CONTENT_BUDGETS);
  const events = new AbortController();
  let state = createUiState(routes, address);
  let layout;
  let viewport;
  let compactToolbar = false;
  let panelPreference = null;
  let pointerActive = false;
  let layoutPending = false;
  let requestAbort;
  let sceneData = {};
  let initialFitPending = true;
  let tracksOverview = true;
  let rendererEvidence;
  let comparisonReference;
  let rectBefore;
  let fitLayoutBefore;
  let pointerStart;
  let pickEpoch = 0;
  let selectedView = 'perspective';
  let northUp = false;
  let panelReturn;

  const wantsPanel = () => state.taskRoute === 'scene' && (panelPreference ?? layout?.detail === 'dock');
  const getRect = () => {
    const {left, top, width, height} = canvas.getBoundingClientRect();
    return {left, top, width, height, dpr: window.devicePixelRatio || 1};
  };
  const motion = window.matchMedia('(prefers-reduced-motion: reduce)');
  function fit(deliberate = false) {
    tracksOverview = true;
    const canvasRect = getRect();
    const sheet = wantsPanel() && layout.detail === 'sheet' ? panel.getBoundingClientRect() : null;
    const rect = unobscuredSceneRect(canvasRect, sheet);
    if (rect.width > 0 && rect.height > 0) bridge.fit?.(rect, {canvasRect, margin: 24, deliberate, reducedMotion: motion.matches});
  }
  function measure() {
    // The XR renderer owns its viewport. Keep the preceding desktop measurement
    // so a same-size return does not apply a second fit over the restored camera.
    if (events.signal.aborted || state.sessionId !== null) return;
    const rect = getRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const resized = !rectBefore || Object.keys(rect).some(key => rect[key] !== rectBefore[key]);
    if (resized) {
      rectBefore = rect;
      bridge.cancelFit?.();
      bridge.resize?.(rect);
    }
    const fitLayout = [viewport.width,viewport.height,layout.detail === 'dock' && wantsPanel()].join(':');
    const layoutChanged = fitLayout !== fitLayoutBefore;
    fitLayoutBefore = fitLayout;
    // Loading notices can resize the canvas without asking to reframe the terrain.
    if ((initialFitPending || resized && layoutChanged && tracksOverview) &&
        state.renderedContext && state.renderedContext.coverage !== 'unavailable') {
      initialFitPending = false;
      fit();
    }
  }

  function notifyRenderer() {
    bridge.updateScene?.({baseMap: state.baseMap, overlays: state.overlays, displayPreview: state.displayPreview,
      selectedItem: state.selectedItem, renderedContext: state.renderedContext});
  }

  function changeHistory(method) {
    if (!history) return;
    const {url, historyState} = routes.historyEntry(state);
    history[method](historyState, '', url);
  }

  function dispatch(action) {
    const previous = state;
    state = reduce(state, action);
    if (state === previous) return;
    if (state.taskRoute !== previous.taskRoute || state.sessionId !== previous.sessionId) bridge.cancelFit?.();
    if (state.contextRequest.generation !== previous.contextRequest.generation) startLoad();
    if (state.baseMap !== previous.baseMap || state.overlays !== previous.overlays ||
        state.displayPreview !== previous.displayPreview || state.selectedItem !== previous.selectedItem) notifyRenderer();
    if (!action.transient && !state.sessionId && ['navigation/route', 'content/request', 'selection/change'].includes(action.type)) {
      changeHistory('pushState');
    }
    if (state.actualSessionBlend !== previous.actualSessionBlend) updateLayout();
    else render();
  }

  function acceptSurface(request, snapshot) {
    const previous = state.renderedContext;
    state = reduce(state, {type: 'content/commit', ...request, version: snapshot.version, items: snapshot.items,
      activeSurfaceId: snapshot.activeSurfaceId, coverage: snapshot.coverage});
    if (state.renderedContext === previous) return;
    const keptPlace = previous?.aoi === state.renderedContext.aoi;
    sceneData = {...(keptPlace ? sceneData : {}), ...snapshot,
      evidence: snapshot.evidence?.activeSurfaceId === snapshot.activeSurfaceId ? snapshot.evidence : null,
      streaming: snapshot.streaming?.activeSurfaceId === snapshot.activeSurfaceId ? snapshot.streaming : null};
    const {generation, version, activeSurfaceId} = state.renderedContext;
    const activeEvidence = rendererEvidence?.activeSurfaceId === activeSurfaceId ? rendererEvidence : snapshot.evidence;
    if (activeEvidence?.activeSurfaceId === activeSurfaceId) {
      state = reduce(state,{type:'evidence/update',generation,renderVersion:version,activeSurfaceId,
        selectionEpoch:state.selectionEpoch,value:activeEvidence});
    }
    notifyRenderer();
    replayPanel.updateContext(sceneData.replayContext, sceneData.syntheticReplay);
    diagnostics.update(state.renderedContext.aoi, sceneData);
    if (state.contextRequest.generation === generation && snapshot.coverage === 'settled') changeHistory('replaceState');
    render();
    measure();
  }

  function startLoad() {
    bridge.cancelFit?.();
    requestAbort?.abort();
    requestAbort = new AbortController();
    const {signal} = requestAbort;
    const {aoi, contentProfile, generation} = state.contextRequest;
    const request = {aoi, contentProfile, generation};
    const publish = snapshot => {
      if (snapshot && !signal.aborted && state.contextRequest.generation === generation) acceptSurface(request, snapshot);
    };
    Promise.resolve().then(() => {
      if (!signal.aborted) return bridge.loadContext(request, {signal, publish});
    }).catch(() => {
      if (!signal.aborted) dispatch({type: 'content/fail', ...request, reason: 'scene-unavailable'});
    });
  }

  const requestContext = (aoi, contentProfile) => dispatch({type: 'content/request', aoi, contentProfile});
  const navigate = (taskRoute,transient = false) => dispatch({type:'navigation/route',taskRoute,transient});
  const routeButtons = new Map(NAV_LABELS.map(([id, label]) => [id, button(label, () => navigate(id))]));
  const navigation = element('nav', {class: 'wb-nav', 'aria-label': 'Workbench'}, ...routeButtons.values());
  const picker = selectField('Place', places, state.aoi, aoi => requestContext(aoi, state.contentProfile));
  picker.element.classList.add('wb-place-select');
  picker.select.setAttribute('aria-label', 'Place');
  const guide = guideOptions ? createGuide({getContext:()=>state,
    capture:()=>({aoi:state.aoi,profile:state.contentProfile,taskRoute:state.taskRoute,selectedItem:state.selectedItem,focused:document.activeElement,panelPreference,
      provenanceOpen:panel.querySelector('[data-wb-provenance]').open,replayOpen:panel.querySelector('[data-wb-replay]').open}),
    restore(snapshot) {
      panelPreference = snapshot.panelPreference;
      panel.querySelector('[data-wb-provenance]').open = snapshot.provenanceOpen;
      panel.querySelector('[data-wb-replay]').open = snapshot.replayOpen;
      navigate(snapshot.taskRoute,true);
      if (snapshot.focused?.isConnected && !snapshot.focused.closest('[hidden]')) snapshot.focused.focus();
    },
    actions:guideOptions.actions,
    runChapter(action,value) {
      if (action === 'provenance' || action === 'replay') {
        const moved = state.taskRoute !== 'scene';
        if (moved) navigate('scene',true);
        setPanel(true);
        const details = panel.querySelector(action === 'provenance' ? '[data-wb-provenance]' : '[data-wb-replay]');
        if (details) {
          details.open = true;
          details.querySelector('summary').focus();
        }
        return true;
      }
      if (action === 'generator' || action === 'validation') {
        const moved = state.taskRoute !== 'assets';
        if (moved) navigate('assets',true);
        extras.openAsset?.(value,action === 'validation' ? 'Evidence' : 'Material');
        return moved;
      }
      if (action === 'evidence' || action === 'revision') {
        const moved = state.taskRoute !== 'evidence';
        if (moved) navigate('evidence',true);
        if (value) extras.revealEvidence?.(value);
        return moved;
      }
      return false;
    },
  }) : null;
  const header = element('header', {class: 'wb-context'},
    element('span', {class: 'wb-context-brand'}, element('span', {class: 'wb-context-mark', 'aria-hidden': 'true'}),
      element('span', {class: 'wb-brand-wide'}, name), element('span', {class: 'wb-brand-compact'}, compactName)),
    navigation, element('div',{class:'wb-context-actions'},guide?.entry ?? '',picker.element));

  const heading = element('h1', {id: 'workbench-place-heading', tabindex: -1});
  const loadStatus = element('div', {class: 'wb-loading', role: 'status'});
  const retry = button('Retry terrain', () => requestContext(state.aoi, state.contentProfile), {hidden: true});
  const fitButton = button('Fit', () => fit(true));
  const north = button('', () => {
    northUp = !northUp;
    bridge.view?.({type: 'north-up', enabled: northUp});
    render();
  }, {'aria-label': 'North-up'});
  north.append(element('span', {class: 'wb-north-wide', 'aria-hidden': 'true'}, 'North-up'),
    element('span', {class: 'wb-north-compact', 'aria-hidden': 'true'}, 'N'));
  const orientation = choices('View', 'orientation', [['perspective', 'Perspective'], ['top', 'Top']], selectedView, value => {
    selectedView = value;
    bridge.view?.({type: 'orientation', value});
  });
  const viewLegend = orientation.element.querySelector('legend');
  viewLegend.classList.add('wb-visually-hidden');
  const orientationHome = element('div',{},orientation.element);
  const shortQuality = element('div',{class:'wb-short-quality',hidden:true});
  const orientationInPanel = element('div', {hidden: true});
  const layers = button('Layers', () => setPanel(!wantsPanel()), {'aria-controls': 'workbench-detail'});
  const annotation = createSelectionAnnotation({
    inspect() {
      setPanel(true,annotation.details);
      inspector.focusSelection();
    },
    useDimBackdrop() {
      customPresentation?.useDimBackdrop?.();
      updateAnnotation();
    },
  });
  canvas.classList.add('wb-terrain');
  if (!canvas.hasAttribute('aria-label')) canvas.setAttribute('aria-label','Terrain canvas. Arrow keys orbit; plus and minus zoom.');
  if (canvas.getAttribute('tabindex') === null) canvas.tabIndex = 0;
  const scene = element('section', {class: 'wb-scene', 'aria-labelledby': heading.id},
    element('header', {class: 'wb-scene-title'}, element('div',{class:'wb-scene-caption'},heading,annotation.context),
      element('p', {class: 'wb-muted'}, sceneDescription), loadStatus, retry),
    element('div',{class:'wb-scene-frame'},canvas,annotation.sceneOverlay),
    element('div', {class: 'wb-scene-controls'},
      element('div',{class:'wb-tool-group'},layers,fitButton,north),orientationHome,shortQuality));

  const panelTitle = element('h2', {id: 'workbench-detail-heading', tabindex: -1}, 'Scene controls');
  const back = button('Close', () => setPanel(false));
  const fitSheet = button('Fit visible area', () => fit(true), {hidden: true});
  const baseMap = choices('Base map', 'base-map', [['terrain', 'Terrain'], ['slope', 'Slope'], ['surface', 'Surface']],
    state.baseMap, value => dispatch({type: 'base-map/change', value}));
  const layerRows = new Map(LAYERS.map(([id, label]) => {
    const row = checkRow(label, id, (overlay, value) => dispatch({type: 'overlay/change', overlay, value}));
    row.note = element('p', {id: `workbench-${id}-reason`, class: 'wb-muted', hidden: true});
    row.input.setAttribute('aria-describedby', row.note.id);
    return [id, row];
  }));
  const budget = selectField('Content budget', CONTENT_BUDGETS, state.contentProfile, profile => requestContext(state.aoi, profile));
  const customPresentation = presentation?.({dispatch, getState:() => state});
  const preview = selectField('Display preview', PREVIEWS, state.displayPreview, value => dispatch({type: 'display/preview', value}));
  const comparisons = element('details',{class:'wb-disclosure wb-detail-tool'},
    element('summary',{},'Compare budgets'),element('div',{class:'wb-budget-comparison'}));
  const theme = selectField('Theme', [['dark', 'Dark studio'], ['light', 'Light mineral']], 'dark', value => {
    document.documentElement.dataset.theme = value;
  });
  const density = selectField('Density', [['auto', 'Automatic'], ['compact', 'Compact'], ['comfortable', 'Comfortable']],
    state.densityPreference, value => { dispatch({type: 'density/change', value}); updateLayout(); });
  const selectItem = item => dispatch({type: 'selection/change', item});
  const inspector = createSelectionInspector(selectItem,item => {
    navigate('assets');
    extras.openAsset?.(item.details.assetId,'Material');
  });
  const replayPanel = createReplayPanel(frame => {
    const rendered = state.renderedContext;
    if (!rendered) return;
    state = reduce(state, {type: 'replay/update', generation: rendered.generation, value: frame});
    bridge.updateReplay?.(frame, rendered);
  });
  const diagnostics = createSceneDiagnostics(id => bridge.retryChunk?.(id,state.renderedContext),{loadAnalysis:bridge.loadAnalysis});
  const panel = element('aside', {id: 'workbench-detail', class: 'wb-detail', 'aria-labelledby': panelTitle.id},
    element('header', {class: 'wb-detail-head'}, panelTitle, back),
    element('div', {class: 'wb-detail-content'}, orientationInPanel, fitSheet, baseMap.element,
      element('section', {class: 'wb-layer-list'}, element('h2', {}, 'Layers'),
        ...[...layerRows.values()].flatMap(row => [row.element, row.note])),
      element('section', {class: 'wb-settings', 'aria-label': 'Presentation settings'}, budget.element,comparisons,
        customPresentation?.element ?? element('div', {class:'wb-views'}, preview.element,
          element('p', {class: 'wb-muted'}, displayHint)), theme.element, density.element), inspector.element,
      replayPanel.element, diagnostics.element));

  const benchmark = runBenchmark ? createLocalBenchmark({getState:()=>state,run:runBenchmark,
    beginScene:()=>navigate('scene',true),restoreRoute:route=>navigate(route,true)}) : null;
  const extras = extraPages({selectItem,getState:()=>state,openBenchmark:benchmark?.open});
  const qualityReadout = createEvidenceStatus('Quality unavailable');
  const resourceReadout = createEvidenceStatus('Resources unavailable');
  const deviceReadout = createEvidenceStatus('Device timing unmeasured');
  const fallbackQuality = createEvidenceStatus('Quality unavailable');
  const fallbackResources = createEvidenceStatus('Resource evidence unavailable');
  const fallbackDevice = createEvidenceStatus('Device timing unmeasured');
  const evidenceBody = element('div', {class: 'wb-card'}, element('h2', {}, 'Current scene'),
    fallbackResources.element, fallbackQuality.element, fallbackDevice.element);
  const assets = extras.assets ?? defaultPage('assets', 'Assets', element('p', {class: 'wb-muted'}, 'Select a feature in Scene to inspect it.'));
  const evidence = extras.evidence ?? defaultPage('evidence', 'Evidence', evidenceBody);
  const quality = button('', () => navigate('evidence'));
  quality.replaceChildren(qualityReadout.element);
  const resources = element('span',{class:'wb-status-resources'},resourceReadout.element);
  const qualityHome = element('span',{},quality);
  const device = element('span',{class:'wb-status-secondary'},deviceReadout.element);
  const statusBar = element('footer', {class: 'wb-status-bar'}, element('div',{class:'wb-status-cluster'},qualityHome,resources,device),
    element('span', {class: 'wb-status-source wb-muted'}, sourceLabel));
  const workspace = element('main', {class: 'wb-workspace'}, scene, panel, assets, evidence);
  root.classList.add('wb-shell');
  root.replaceChildren(header,workspace,statusBar,guide?.region ?? '',guide?.live ?? '',benchmark?.element ?? '');

  function setPanel(open,returnTo = layers) {
    if (open) panelReturn = returnTo;
    panelPreference = open;
    render();
    if (!open) (panelReturn?.closest('[hidden]') ? layers : panelReturn ?? layers).focus();
    else (layout.detail === 'focused' ? back : panelTitle).focus();
  }

  function positionSelection(timestamp) {
    if (events.signal.aborted || !bridge.projectSelection || scene.hidden || !state.selectedItem ||
        state.actualSessionBlend || !state.overlays.entities) return;
    updateAnnotation();
    const rect = getRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const sheet = wantsPanel() && layout.detail === 'sheet' ? panel.getBoundingClientRect() : null;
    annotation.project(bridge.projectSelection(state.selectedItem,state.renderedContext,timestamp),
      rect,unobscuredSceneRect(rect,sheet));
  }

  function updateAnnotation() {
    const display = customPresentation?.getTreatment?.();
    annotation.update({item:state.selectedItem,activeSurfaceId:state.renderedContext?.activeSurfaceId,supported:!!bridge.projectSelection,
      showPosition:!!bridge.projectSelection && !state.actualSessionBlend,
      entities:state.overlays.entities,additive:state.displayPreview === 'optical-additive' && !state.actualSessionBlend,
      backdrop:display?.backdrop});
  }

  function updateLayout() {
    if (pointerActive) { layoutPending = true; return; }
    layoutPending = false;
    const visualViewport = window.visualViewport;
    const width = visualViewport?.width ?? window.innerWidth;
    const height = visualViewport?.height ?? window.innerHeight;
    viewport = {width,height};
    const focusWithinInspector = wantsPanel() && panel.contains(document.activeElement);
    if (focusWithinInspector) panelPreference = true;
    layout = sceneLayout({width,height,actualSessionBlend:state.actualSessionBlend,
      inputCapabilities: state.inputCapabilities, densityPreference: state.densityPreference});
    compactToolbar = layout.layoutClass === 'phone' && (width <= 350 || layout.shortHeight);
    state = reduce(state, {type: 'layout/change', value: layout.layoutClass});
    root.style.setProperty('--wb-viewport-height', `${height}px`);
    root.style.setProperty('--wb-phone-sheet-height', `${Math.floor(height * .45)}px`);
    render();
  }

  function render() {
    if (!layout) return;
    const visible = wantsPanel();
    const focused = visible && layout.detail === 'focused';
    const orientationFocus = orientation.element.contains(document.activeElement) ? document.activeElement : null;
    Object.assign(root.dataset, {layout: layout.layoutClass, detail: layout.detail, detailVisible: String(visible),
      density: layout.density, short: String(layout.shortHeight)});
    for (const [id, control] of routeButtons) {
      if (id === state.taskRoute) control.setAttribute('aria-current', 'page');
      else control.removeAttribute('aria-current');
    }
    const rendered = state.renderedContext;
    heading.textContent = names.get(rendered?.aoi ?? state.aoi);
    picker.select.value = state.aoi;
    budget.select.value = state.contentProfile;
    preview.select.value = state.displayPreview;
    customPresentation?.update?.(state);
    updateAnnotation();
    baseMap.setValue(state.baseMap);
    for (const [key, row] of layerRows) {
      const availability = sceneData.layers?.[key];
      row.input.checked = state.overlays[key];
      row.input.disabled = availability?.state === 'unavailable' || availability?.state === 'loading';
      row.note.hidden = !row.input.disabled;
      row.note.textContent = availability?.reason ?? (availability?.state === 'loading' ? 'Loading layer' : 'Layer unavailable');
    }
    const prior = rendered ? ` Showing ${names.get(rendered.aoi)} · ${budgets.get(rendered.contentProfile)}.` : '';
    const loading = state.contextRequest.status === 'loading';
    const failed = state.contextRequest.status === 'failed';
    const message = loading ? `Loading ${names.get(state.aoi)} · ${budgets.get(state.contentProfile)}.${prior}` :
      failed ? `Unable to load ${names.get(state.aoi)} · ${budgets.get(state.contentProfile)}.${prior}` : '';
    if (loadStatus.textContent !== message) loadStatus.textContent = message;
    retry.hidden = !failed;
    inspector.update(state.selectableItems,state.selectedItem,state.selectionNotice);
    diagnostics.setStation(bridge.getStation?.(state.selectedItem,state.renderedContext));
    const sceneEvidence = rendered?.activeSurfaceId === rendererEvidence?.activeSurfaceId && rendererEvidence ?
      rendererEvidence : sceneData.evidence ?? null;
    qualityReadout.update(sceneEvidence?.quality);
    resourceReadout.update(sceneEvidence?.resources);
    deviceReadout.update(sceneEvidence?.device);
    if (!extras.evidence) {
      fallbackResources.update(sceneEvidence?.resources);
      fallbackQuality.update(sceneEvidence?.quality);
      fallbackDevice.update(sceneEvidence?.device);
    }
    if (sceneData.comparisons !== comparisonReference) {
      comparisonReference = sceneData.comparisons;
      const rows = (comparisonReference ?? []).map(row => element('li',{},
        element('strong',{},budgets.get(row.profile) ?? row.profile),
        element('p',{class:'wb-muted'},row.summary)));
      comparisons.hidden = rows.length === 0;
      comparisons.lastChild.replaceChildren(element('p',{class:'wb-muted'},
        'Prepared reference · same nominal distance and view setup'),element('ul',{},...rows));
    }
    north.setAttribute('aria-pressed', String(northUp));
    layers.setAttribute('aria-expanded', String(visible));
    back.textContent = focused ? 'Back' : 'Close';
    scene.hidden = state.taskRoute !== 'scene' || focused;
    panel.hidden = !visible;
    fitSheet.hidden = layout.detail !== 'sheet';
    orientationHome.hidden = compactToolbar;
    orientationInPanel.hidden = !compactToolbar;
    const orientationTarget = compactToolbar ? orientationInPanel : orientationHome;
    if (orientation.element.parentNode !== orientationTarget) {
      orientationTarget.append(orientation.element);
      viewLegend.classList.toggle('wb-visually-hidden', !compactToolbar);
      if (orientationFocus) (compactToolbar && !visible ? layers : orientationFocus).focus();
    }
    assets.hidden = state.taskRoute !== 'assets';
    evidence.hidden = state.taskRoute !== 'evidence';
    const compactQuality = layout.layoutClass === 'phone' && layout.shortHeight;
    shortQuality.hidden = !compactQuality;
    statusBar.hidden = state.taskRoute !== 'scene' || compactQuality;
    const qualityTarget = compactQuality ? shortQuality : qualityHome;
    if (quality.parentNode !== qualityTarget) {
      const hadFocus = document.activeElement === quality;
      qualityTarget.append(quality);
      if (hadFocus) quality.focus();
    }
    extras.update?.(state,sceneData);
    guide?.update();
    benchmark?.update(state);
    if (state.focusRequest) {
      if (state.focusRequest.target === 'xr-entry') customPresentation?.focusEntry?.();
      const target = state.focusRequest.target === 'xr-entry' && customPresentation?.focusEntry ? null :
        state.taskRoute === 'scene' ? (focused ? back : heading) :
        (state.taskRoute === 'assets' ? assets : evidence).querySelector('h1');
      target?.focus();
      state = reduce(state, {type: 'focus/handled', id: state.focusRequest.id});
    }
  }

  const coarse = window.matchMedia('(pointer: coarse)');
  const listen = (target, type, action) => target?.addEventListener(type, action, {signal: events.signal});
  const readInput = () => {
    state = reduce(state, {type: 'input/change', capabilities: {coarsePointer: coarse.matches,
      finePointer: window.matchMedia('(pointer: fine)').matches, keyboard: true, touch: navigator.maxTouchPoints > 0}});
    updateLayout();
  };
  listen(root, 'pointerdown', () => { pointerActive = true; });
  listen(canvas,'pointerdown',event => {pointerStart={x:event.clientX,y:event.clientY};});
  listen(canvas,'pointermove',event => {
    if (pointerStart && Math.hypot(pointerStart.x-event.clientX,pointerStart.y-event.clientY) > 5) tracksOverview=false;
  });
  listen(canvas,'wheel',() => {tracksOverview=false;});
  function finishPointer() {
    pointerActive = false;
    if (layoutPending) updateLayout();
  }
  listen(window, 'pointerup', finishPointer);
  listen(window, 'pointercancel', () => { pointerStart = null; finishPointer(); });
  listen(window, 'blur', () => { pointerStart = null; finishPointer(); });
  listen(canvas, 'click', async event => {
    const start = pointerStart;
    pointerStart = null;
    if (!bridge.pick || !start || event.button !== 0 || Math.hypot(start.x - event.clientX, start.y - event.clientY) > 5) return;
    const epoch = ++pickEpoch;
    const rendered = state.renderedContext;
    const selectionEpoch = state.selectionEpoch;
    const rect = getRect();
    try {
      const item = await bridge.pick({x: event.clientX - rect.left, y: event.clientY - rect.top, rect, rendered});
      if (item && !events.signal.aborted && epoch === pickEpoch && state.renderedContext === rendered &&
          state.selectionEpoch === selectionEpoch && state.taskRoute === 'scene') {
        selectItem(item);
        if (state.selectedItem) setPanel(true);
      }
    } catch { /* Renderer pick failures do not replace a current selection. */ }
  });
  listen(canvas, 'keydown', event => {
    const action = VIEW_KEYS.get(event.key);
    if (action && bridge.view) {
      event.preventDefault();
      tracksOverview = false;
      bridge.view({type: 'step', action, pan: event.shiftKey});
    }
  });
  listen(root, 'keydown', event => {
    if (event.key !== 'Escape' || event.target.tagName === 'SELECT') return;
    if (benchmark?.dismiss() || guide?.close()) {event.preventDefault();return;}
    if (wantsPanel()) setPanel(false);
  });
  listen(window, 'resize', updateLayout);
  listen(window.visualViewport, 'resize', updateLayout);
  listen(coarse, 'change', readInput);
  listen(motion, 'change', () => { if (motion.matches) bridge.cancelFit?.(); });
  if (history) listen(window, 'popstate', () => dispatch({type: 'navigation/restore', url: window.location.href}));
  const observer = new ResizeObserver(measure);
  observer.observe(canvas);
  replayPanel.updateContext(undefined, undefined);
  diagnostics.update(undefined, {});
  const unsubscribeEvidence = bridge.observeEvidence?.(evidence => {
    const rendered = state.renderedContext;
    if (!rendered || rendered.activeSurfaceId !== evidence?.activeSurfaceId) return;
    rendererEvidence = evidence;
    state = reduce(state,{type:'evidence/update',generation:rendered.generation,renderVersion:rendered.version,
      activeSurfaceId:rendered.activeSurfaceId,selectionEpoch:state.selectionEpoch,value:evidence});
    render();
  });
  readInput();
  startLoad();
  return Object.freeze({dispatch, positionSelection, getState: () => state, destroy() {
    events.abort();
    requestAbort?.abort();
    observer.disconnect();
    replayPanel.dispose();
    guide?.dispose();
    benchmark?.dispose();
    unsubscribeEvidence?.();
    diagnostics.dispose();
    customPresentation?.destroy?.();
    bridge.dispose?.();
    root.replaceChildren();
  }});
}
