import {button, checkRow, choices, element, selectField} from './components/controls.js';
import {createUiReducer, createUiState, readMapPreferences, saveMapPreferences} from './state.js';
import {createBudgetComparison} from './scene/budget-comparison.js';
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
const LAYERS = [['travel', 'Travel routes'], ['contours', 'Contours'], ['grid', 'Grid'], ['streams', 'Streams'], ['entities', 'Entities'], ['scatter', 'Scatter'], ['state', 'Replay marker'], ['radar', 'Radar sweep']];
const NAV_LABELS = [['scene', 'Scene'], ['assets', 'Assets'], ['evidence', 'Evidence']];
const BASE_MAP_DETAILS = {
  terrain: {
    title: 'Terrain',
    description: 'Shaded 3D relief built from USGS 3DEP elevation tiles, clipped and resampled to a 10 m grid for each map area.',
    path: 'M2 19 9 6l4 8 3-5 6 10H2Zm4-7 3 2 2-2',
  },
  slope: {
    title: 'Slope',
    description: 'Colors show how steep the ground is, calculated from elevation changes between neighboring cells in the USGS 3DEP grid.',
    path: 'M3 5v14h18L3 5Zm5 14a5 5 0 0 0-1-4',
  },
  surface: {
    title: 'Surface',
    description: 'Colors show modeled classes such as rock and wash. Rules classify the USGS 3DEP grid by height, slope, aspect and drainage.',
    path: 'm2 8 10-5 10 5-10 5L2 8Zm0 4 10 5 10-5M2 16l10 5 10-5',
  },
  imagery: {
    title: 'Satellite / aerial',
    description: 'USDA NAIP aerial photos are clipped, aligned to the elevation grid and loaded from the site as map textures.',
    path: 'M3 4h18v16H3zM3 16l5-5 4 4 3-3 6 6M17 8h.01',
  },
};
const VIEW_KEYS = new Map([['ArrowLeft', 'left'], ['ArrowRight', 'right'], ['ArrowUp', 'up'],
  ['ArrowDown', 'down'], ['+', 'zoom-in'], ['-', 'zoom-out']]);

function defaultPage(task, label, body) {
  return element('section', {class: 'wb-route-page', 'aria-labelledby': `${task}-heading`},
    element('header', {}, element('h1', {id: `${task}-heading`, tabindex: -1}, label)), body);
}

function mapReadout(id) {
  const notice = element('p', {id, role: 'status'});
  const resolution = element('p');
  const credit = element('p');
  return {notice, resolution, credit, element: element('div', {class: 'wb-map-readout wb-muted'}, notice, resolution, credit)};
}

function mapIcon(d) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(svg.namespaceURI, 'path');
  path.setAttribute('d', d);
  svg.append(path);
  return svg;
}

function updateText(node, text) {
  if (node.textContent !== text) node.textContent = text;
}

function mapCredit(source) {
  return source?.attribution || [source?.provider, source?.product, source?.license].filter(Boolean).join(' · ');
}

function groundSampling(metres) {
  return Number.isFinite(metres) && metres > 0 ? `${metres} m/px` : 'unknown';
}

/**
 * Mount the DOM adapter. loadContext(request, {signal, publish}) publishes ordered surface snapshots.
 * The renderer owns canvas input and must discard aborted requests before attaching renderer data.
 * resize(rect), fit(rect, {margin, deliberate, reducedMotion}), view(action), updateScene(state) and pick(point)
 * receive CSS-pixel geometry and stable identities. Usable canvas bounds exclude the shell and dock.
 * observeMapContext(listener) reports map layer status and source details scoped to a request's aoi and generation.
 */
export function mountWorkbench(root, {canvas, routes, places, bridge, address, history = null,
  name = 'Terrain workbench', compactName = name, sceneDescription = '', compactSceneDescription = sceneDescription,
  sourceLabel = '', compactSourceLabel = sourceLabel, extraPages = () => ({}),
  presentation,guideOptions,runBenchmark,loadPreview,assetScale,terrainScale,replayIntro,autoIntro=false,displayHint = 'Preview · physical readability unmeasured'} = {}) {
  const reduce = createUiReducer(routes);
  const names = new Map(places);
  const budgets = new Map(CONTENT_BUDGETS);
  const events = new AbortController();
  let mapStorage;
  try { mapStorage = window.localStorage; } catch { /* Storage can be blocked by the browser. */ }
  let state = createUiState(routes, address, readMapPreferences(mapStorage));
  let layout;
  let viewport;
  let compactToolbar = false;
  let panelPreference = null;
  const activePointers = new Set();
  let layoutPending = false;
  let requestAbort;
  let sceneData = {};
  let mapContext;
  let initialFitPending = true;
  let tracksOverview = true;
  let rendererEvidence;
  let rectBefore;
  let fitLayoutBefore;
  let pointerStart;
  let pickEpoch = 0;
  let selectedView = 'perspective';
  let northUp = false;
  let panelReturn;
  let touchMode = 'select';
  let presenter = false;
  let savedPanelPreference;
  let guideOriginRoute;
  let nextScaleUpdate = 0;
  let shownScale;

  const wantsPanel = () => state.taskRoute === 'scene' && (panelPreference ?? layout?.detail === 'dock');
  const getRect = () => {
    const {left, top, width, height} = canvas.getBoundingClientRect();
    return {left, top, width, height, dpr: window.devicePixelRatio || 1};
  };
  const motion = window.matchMedia('(prefers-reduced-motion: reduce)');
  function visibleSceneRect(rect) {
    const sheet = wantsPanel() && layout.detail === 'sheet' ? panel.getBoundingClientRect() : null;
    return unobscuredSceneRect(rect, sheet);
  }
  function getMapLabelViewport() {
    if (events.signal.aborted || scene.hidden || scene.inert || state.actualSessionBlend) return null;
    const rect = unobscuredSceneRect(getRect(), panel.getClientRects()[0]);
    return rect.width > 0 && rect.height > 0 ? rect : null;
  }
  function fit(deliberate = false) {
    tracksOverview = true;
    const canvasRect = getRect();
    const rect = visibleSceneRect(canvasRect);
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
    const fitLayout = [viewport.width,viewport.height].join(':');
    const layoutChanged = fitLayout !== fitLayoutBefore;
    fitLayoutBefore = fitLayout;
    // Loading notices can resize the canvas without asking to reframe the terrain.
    if ((initialFitPending || resized && layoutChanged && tracksOverview) &&
        state.renderedContext && state.renderedContext.coverage !== 'unavailable') {
      initialFitPending = false;
      fit();
    }
  }

  // Keep the user's layer choices intact while the intro temporarily holds each effect.
  const pendingIntro = new Set();
  const effectiveMap = () => pendingIntro.has('terrain') ? 'terrain' : state.baseMap;
  function notifyRenderer() {
    const overlays = {...state.overlays};
    for (const key of pendingIntro) if (key in overlays) overlays[key] = false;
    bridge.updateScene?.({baseMap: effectiveMap(), overlays, radarSpeed: state.radarSpeed, displayPreview: state.displayPreview,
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
    if (state.baseMap !== previous.baseMap || state.overlays.travel !== previous.overlays.travel) {
      saveMapPreferences(mapStorage, state);
    }
    if (state.baseMap !== previous.baseMap || state.overlays !== previous.overlays || state.radarSpeed !== previous.radarSpeed ||
        state.displayPreview !== previous.displayPreview || state.selectedItem !== previous.selectedItem) notifyRenderer();
    if (!action.transient && !state.sessionId &&
        ['navigation/route', 'navigation/evidence-section', 'content/request', 'selection/change'].includes(action.type)) {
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
    onChapterChange() {
      guideOriginRoute = null;
      extras.setGuideReturn?.(null);
    },
    capture:()=>({aoi:state.aoi,profile:state.contentProfile,taskRoute:state.taskRoute,selectedItem:state.selectedItem,focused:document.activeElement,panelPreference,
      budgetsOpen:comparisons.element.open,provenanceOpen:panel.querySelector('[data-wb-provenance]').open,replayEnabled:state.overlays.state}),
    restore(snapshot) {
      guideOriginRoute = null;
      extras.setGuideReturn?.(null);
      panelPreference = snapshot.panelPreference;
      comparisons.element.open = snapshot.budgetsOpen;
      panel.querySelector('[data-wb-provenance]').open = snapshot.provenanceOpen;
      dispatch({type:'overlay/change',overlay:'state',value:snapshot.replayEnabled});
      navigate(snapshot.taskRoute,true);
      if (snapshot.focused?.isConnected && !snapshot.focused.closest('[hidden]')) snapshot.focused.focus();
    },
    actions:guideOptions.actions,includeVideo:guideOptions.includeVideo,includeUnity:guideOptions.includeUnity,manual:guideOptions.manual,
    runChapter(action,value) {
      if (action === 'budgets') {
        if (state.taskRoute !== 'scene') navigate('scene',true);
        setPanel(true);
        comparisons.element.open = true;
        comparisons.element.querySelector('summary').focus();
        return true;
      }
      if (action === 'provenance' || action === 'replay') {
        const moved = state.taskRoute !== 'scene';
        if (moved) navigate('scene',true);
        setPanel(true);
        if (action === 'replay') {
          dispatch({type:'overlay/change',overlay:'state',value:true});
          layerRows.get('state').input.focus();
          return true;
        }
        const details = panel.querySelector('[data-wb-provenance]');
        if (details) {
          details.open = true;
          details.querySelector('summary').focus();
        }
        return true;
      }
      if (action === 'assets' || action === 'validation') {
        const moved = state.taskRoute !== 'assets';
        if (moved) navigate('assets',true);
        extras.browseAssets?.();
        return moved;
      }
      if (action === 'evidence' || action === 'revision' || action === 'shelf') {
        const moved = state.taskRoute !== 'evidence';
        if (action !== 'evidence') guideOriginRoute ??= state.taskRoute;
        if (moved) navigate('evidence',true);
        if (value) {
          extras.setGuideReturn?.(() => {
            navigate(guideOriginRoute ?? 'scene',true);
            guideOriginRoute = null;
            guide.focusAction(value);
          });
          extras.revealEvidence?.(value);
        }
        return moved;
      }
      return false;
    },
  }) : null;
  const helpSummary = element('summary',{},'Help');
  const presenterEntry = button('Presenter view',() => setPresenter(true));
  const presenterExit = button('Exit presenter',() => setPresenter(false),{hidden:true,class:'wb-button wb-presenter-exit'});
  const helpCard = element('div',{class:'wb-card wb-help-card'},
    element('p',{},sourceLabel),
    element('p',{},'Drag to orbit. Use arrow keys to orbit, Shift with arrows to pan, and plus or minus to zoom.'),
    element('p',{},'On touch, tap a feature to select and drag with one finger to rotate. Use two fingers to pan or pinch, or open Touch tools for Orbit, Pan and zoom.'),
    presenterEntry);
  const help = element('details',{class:'wb-help'},helpSummary,helpCard);
  function setPresenter(enabled) {
    presenter = enabled;
    if (enabled) {
      savedPanelPreference = panelPreference;
      panelPreference = false;
    } else panelPreference = savedPanelPreference;
    help.open = false;
    presenterExit.hidden = !enabled;
    help.hidden = enabled;
    render();
    (enabled ? presenterExit : helpSummary).focus();
  }
  const contextActions = element('div',{class:'wb-context-actions'},guide?.entry ?? '',picker.element);
  const header = element('header', {class: 'wb-context'},
    element('div', {class: 'wb-context-brand'}, element('span', {class: 'wb-context-mark', 'aria-hidden': 'true'}),
      element('span', {class: 'wb-brand-wide'}, name), element('span', {class: 'wb-brand-compact'}, compactName),help,presenterExit),
    navigation,contextActions);

  const heading = element('h1', {id: 'workbench-place-heading', tabindex: -1});
  const loadStatus = element('div', {class: 'wb-loading', role: 'status'});
  const retry = button('Retry terrain', () => requestContext(state.aoi, state.contentProfile), {hidden: true});
  const fitButton = button('Fit', () => fit(true));
  const resetButton = button('Reset', () => {
    selectedView = 'perspective';
    northUp = false;
    orientation.setValue(selectedView);
    bridge.view?.({type:'reset'});
    fit();
    north.setAttribute('aria-pressed','false');
  },{'aria-label':'Reset view'});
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
  const fromIntro = control => {
    if (!help.contains(control)) return control;
    help.open = false;
    return helpSummary;
  };
  const explore = button('Show features', () => setPanel(!wantsPanel(),fromIntro(explore)),
    {'aria-controls': 'workbench-detail', 'data-feature-toggle': ''});
  const exploreLabel = element('span', {}, 'Show features');
  explore.replaceChildren(exploreLabel);
  const tour = guide ? button('Tour the production decisions',() => guide.startOverview(fromIntro(tour),'carl')) : '';
  const scaleText = element('span',{});
  const scaleRule = element('span',{class:'wb-scale-rule','aria-hidden':'true'});
  const scale = element('div',{class:'wb-scale',hidden:true,'aria-label':'Scene scale at the focal point'},scaleRule,scaleText);
  const touchToolsSummary = element('summary',{'aria-label':'Touch tools'},
    element('span',{class:'wb-touch-wide','aria-hidden':'true'},'Touch tools'),
    element('span',{class:'wb-touch-compact','aria-hidden':'true'},'Touch'));
  const touchControls = choices('Touch action','scene-touch-action',[['select','Select'],['orbit','Orbit'],['pan','Pan']],touchMode,value => {
    touchMode = value;
    bridge.view?.({type:'touch-mode',value});
  });
  function zoom(action) {
    tracksOverview = false;
    bridge.view?.({type:'step',action});
  }
  const touchTools = element('details',{class:'wb-touch-tools',hidden:true},touchToolsSummary,
    element('div',{class:'wb-card wb-touch-card'},touchControls.element,
      element('div',{class:'wb-tool-group'},button('Zoom in',()=>zoom('zoom-in')),button('Zoom out',()=>zoom('zoom-out'))),
      element('p',{class:'wb-muted'},'Use two fingers to pan or pinch.'),
      button('Close touch tools',() => {touchTools.open = false;touchToolsSummary.focus();})));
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
  const purpose = element('p',{class:'wb-muted'},sceneDescription);
  const sceneInfo = element('div',{class:'wb-scene-info'},purpose,scale);
  const introActions = element('div',{class:'wb-tool-group wb-intro-actions'},tour,explore);
  const sceneIntro = element('div',{class:'wb-scene-intro'},sceneInfo,introActions);
  const compactPurpose = element('p',{class:'wb-compact-purpose wb-muted',hidden:true},compactSceneDescription);
  const sceneCaption = element('div',{class:'wb-scene-caption'},heading,annotation.context);
  const sceneFrame = element('div',{class:'wb-scene-frame'},canvas,annotation.sceneOverlay);
  const cameraTools = element('div',{class:'wb-tool-group'},fitButton,north,resetButton,touchTools);
  const scene = element('section', {class: 'wb-scene', 'aria-labelledby': heading.id},
    element('header', {class: 'wb-scene-title'},sceneCaption,sceneIntro,compactPurpose,loadStatus,retry),
    sceneFrame,
    element('div', {class: 'wb-scene-controls'},cameraTools,orientationHome,shortQuality));

  const panelTitle = element('h2', {id: 'workbench-detail-heading', tabindex: -1}, 'Features');
  const back = button('Back', () => setPanel(false), {hidden: true});
  const fitSheet = button('Fit visible area', () => fit(true), {hidden: true});
  const baseMap = choices('Base map', 'base-map',
    Object.entries(BASE_MAP_DETAILS).map(([key, {title, path}]) => [key, title, mapIcon(path)]),
    state.baseMap, value => dispatch({type: 'base-map/change', value}));
  baseMap.element.classList.add('wb-base-map-choices');
  const imageryInfo = mapReadout('workbench-imagery-status');
  const baseMapTitle = element('h3', {id: 'workbench-base-map-title'});
  const baseMapDescription = element('p', {class: 'wb-muted'});
  const baseMapInfo = element('section', {class: 'wb-base-map-info', 'aria-labelledby': baseMapTitle.id},
    baseMapTitle, baseMapDescription, imageryInfo.element);
  baseMap.element.querySelector('[value="imagery"]').setAttribute('aria-describedby', imageryInfo.notice.id);
  const travelInfo = mapReadout('workbench-travel-status');
  const travelLegend = element('ul', {class: 'wb-travel-legend', 'aria-label': 'Travel legend', hidden: true},
    ...[['road', 'Roads'], ['rail', 'Railways'], ['trail', 'Trails']].map(([kind, label]) =>
      element('li', {}, element('span', {class: `wb-travel-swatch wb-travel-swatch--${kind}`, 'aria-hidden': 'true'}), label)));
  const resetMap = button('Reset map layers', () => {
    dispatch({type: 'map/reset'});
    baseMap.element.querySelector('[value="terrain"]').focus();
  });
  const introReplay = replayIntro ? button('Replay Intro', replayIntro) : null;
  const mapActions = element('div', {class: 'wb-map-actions'}, resetMap, introReplay ?? '');
  const terrainScaleControl = terrainScale ? selectField('Terrain vertical scale', [], '',
    value => terrainScale.change(Number(value))) : null;
  const layerRows = new Map(LAYERS.map(([id, label]) => {
    const row = checkRow(label, id, (overlay, value) => {
      dispatch({type: 'overlay/change', overlay, value});
    });
    row.note = element('p', {id: `workbench-${id}-reason`, class: 'wb-muted', hidden: true});
    row.input.setAttribute('aria-describedby', id === 'travel' ? travelInfo.notice.id : row.note.id);
    return [id, row];
  }));
  const radarReadout = element('output', {for:'wb-radar-speed', class:'wb-radar-readout'});
  const radarSlider = element('input', {id:'wb-radar-speed', type:'range', min:-2, max:2, step:0.1,
    'aria-label':'Radar sweep speed', 'aria-describedby':'wb-radar-speed-help'});
  radarSlider.addEventListener('input', () => dispatch({type:'radar/speed', value:Number(radarSlider.value)}));
  const radarControl = element('div', {class:'wb-radar-speed'},
    element('div', {class:'wb-radar-speed-heading'}, element('label', {for:'wb-radar-speed'}, 'Sweep speed'), radarReadout),
    radarSlider, element('div', {class:'wb-radar-stops'},
      button('−2×', () => dispatch({type:'radar/speed', value:-2}), {'aria-label':'Double speed counterclockwise'}),
      button('Pause', () => dispatch({type:'radar/speed', value:0})),
      button('2×', () => dispatch({type:'radar/speed', value:2}), {'aria-label':'Double speed clockwise'})),
    element('p', {id:'wb-radar-speed-help', class:'wb-muted'}, 'Negative reverses · zero pauses'));
  const budget = selectField('Content budget', CONTENT_BUDGETS, state.contentProfile, profile => requestContext(state.aoi, profile));
  const customPresentation = presentation?.({dispatch, getState:() => state});
  const preview = selectField('Display preview', PREVIEWS, state.displayPreview, value => dispatch({type: 'display/preview', value}));
  const comparisons = createBudgetComparison({
    placeLabels:names,
    onUse:requestContext,
    onEvidence(aoi,profile) {
      if (state.contentProfile !== profile) requestContext(aoi,profile);
      navigate('evidence');
    },
  });
  const theme = selectField('Theme', [['dark', 'Dark studio'], ['light', 'Light mineral']], 'dark', value => {
    document.documentElement.dataset.theme = value;
  });
  const density = selectField('Density', [['auto', 'Automatic'], ['compact', 'Compact'], ['comfortable', 'Comfortable']],
    state.densityPreference, value => { dispatch({type: 'density/change', value}); updateLayout(); });
  const selectItem = item => {
    if (item) {
      tracksOverview = false;
      bridge.cancelFit?.();
    }
    dispatch({type: 'selection/change', item});
  };
  const inspector = createSelectionInspector(selectItem,item => {
    navigate('assets');
    extras.openAsset?.(item.details.assetId,'Material');
  },{loadPreview});
  const replayPanel = createReplayPanel(frame => {
    const rendered = state.renderedContext;
    if (!rendered) return;
    state = reduce(state, {type: 'replay/update', generation: rendered.generation, value: frame});
    bridge.updateReplay?.(frame, rendered);
  }, {embedded:true});
  const diagnostics = createSceneDiagnostics(id => bridge.retryChunk?.(id,state.renderedContext),{loadAnalysis:bridge.loadAnalysis});
  const assetScaleControl = assetScale ? selectField('Asset display scale',assetScale.options,assetScale.value,
    value => assetScale.change(Number(value))) : null;
  if (assetScaleControl) assetScaleControl.select.setAttribute('aria-describedby','wb-asset-scale-help');
  const featureControls = new Map([
    ['state', replayPanel.element],
    ['radar', radarControl],
  ]);
  if (assetScaleControl) featureControls.set('entities', element('div', {class:'wb-tool-content'},
    assetScaleControl.element, element('p', {id:'wb-asset-scale-help', class:'wb-muted'},
      'At 1×, props use the terrain’s map scale. Each station grows as a unit up to the size its site can fit. Other props grow around their placement points.')));
  const featureGroups = [...layerRows].map(([id, row]) => {
    const controls = featureControls.get(id);
    const group = element('div', {class:'wb-feature', 'data-feature':id}, row.element, row.note);
    if (id === 'travel') group.append(travelLegend, travelInfo.element);
    if (controls) {
      row.rollout = element('div', {id:`workbench-${id}-controls`, class:'wb-feature-rollout',
        'aria-hidden':'true', inert:true}, element('div', {class:'wb-feature-clip'},
        element('div', {class:'wb-feature-controls'}, controls)));
      row.input.setAttribute('aria-controls', row.rollout.id);
      group.append(row.rollout);
    }
    return group;
  });
  const panel = element('aside', {id: 'workbench-detail', class: 'wb-detail', hidden: true, 'aria-labelledby': panelTitle.id},
    element('header', {class: 'wb-detail-head'}, panelTitle, back),
    element('div', {class: 'wb-detail-content'}, orientationInPanel, fitSheet,
      element('div', {class: 'wb-map-base'}, baseMap.element, baseMapInfo, mapActions),
      terrainScaleControl?.element ?? '',
      element('section', {class: 'wb-layer-list wb-feature-list', 'aria-label':'Scene features'}, ...featureGroups),
      inspector.element,
      element('section', {class: 'wb-settings', 'aria-label': 'Presentation settings'},
        element('h2', {}, 'Presentation'), budget.element,comparisons.element,
        customPresentation?.element ?? element('div', {class:'wb-views'}, preview.element,
          element('p', {class: 'wb-muted'}, displayHint)), theme.element, density.element),
      diagnostics.element));

  const benchmark = runBenchmark ? createLocalBenchmark({getState:()=>state,run:runBenchmark,
    beginScene:()=>navigate('scene',true),restoreRoute:route=>navigate(route,true)}) : null;
  const extras = extraPages({selectItem,getState:()=>state,openBenchmark:benchmark?.open,
    openEvidenceSection:section => dispatch({type:'navigation/evidence-section',section})});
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
  function statusHelp(id, label, copy) {
    const tip = element('span',{id:`wb-status-help-${id}`,class:'wb-status-tip',popover:'auto'},copy);
    const trigger = button('?',null,{class:'wb-button wb-layer-help-button wb-status-help',
      'aria-label':`About ${label}`,popovertarget:tip.id});
    tip.addEventListener('beforetoggle',event => {
      if (event.newState !== 'open') return;
      const bounds = trigger.getBoundingClientRect();
      tip.style.setProperty('--wb-tip-x',`${bounds.left + bounds.width / 2}px`);
      tip.style.setProperty('--wb-tip-y',`${document.documentElement.clientHeight - bounds.top}px`);
    });
    return [trigger,tip];
  }
  const qualityGroup = element('span',{class:'wb-status-item'},quality,
    ...statusHelp('quality','terrain quality',
      'This estimates how far the simplified terrain could deviate from its source elevation at the camera’s focus distance, in screen pixels. Lower values mean a closer visual match. A value above 4 px triggers a warning. Select the quality reading for more evidence.'));
  const resources = element('span',{class:'wb-status-item wb-status-resources'},resourceReadout.element,
    ...statusHelp('resources','triangle count',
      'This counts the triangles rendered in the whole Web frame. It shows how much geometry the renderer is drawing. A warning means the triangle count or the number of draw calls exceeded the selected budget.'));
  const qualityHome = element('span',{},qualityGroup);
  const device = element('span',{class:'wb-status-item wb-status-secondary'},deviceReadout.element,
    ...statusHelp('device','device timing',
      'This tells you whether rendering time was measured on a device. Unmeasured means this readout has no frame-time result. Timing helps determine whether a scene can run smoothly on the tested hardware.'));
  const statusExplore = element('div',{class:'wb-status-explore',hidden:true});
  const statusSource = element('span',{class:'wb-status-source wb-muted'},sourceLabel);
  const source = element('span',{class:'wb-status-item wb-status-attribution',hidden:!sourceLabel},statusSource,
    ...statusHelp('source','elevation source',
      'This identifies where the terrain elevations came from. Knowing the source helps you trace the terrain’s shape and understand what data the model represents.'));
  const statusBar = element('footer', {class: 'wb-status-bar'}, element('div',{class:'wb-status-cluster'},qualityHome,resources,device),
    source,statusExplore);
  const workspace = element('main', {class: 'wb-workspace'}, scene, panel, assets, evidence);
  root.classList.add('wb-shell');
  root.replaceChildren(header,workspace,statusBar,guide?.region ?? '',guide?.live ?? '',benchmark?.element ?? '');

  const introControls = new Map(featureGroups.map(group => [group.dataset.feature,group]));
  for (const input of baseMap.element.querySelectorAll('input')) introControls.set(input.value,input.closest('label'));
  if (terrainScaleControl) introControls.set('scale',terrainScaleControl.element);
  for (const node of introControls.values()) node.classList.add('wb-intro-control');
  let introRun, lastStep = -1, lastActivation = -1, lastCycle = -1;
  if (autoIntro && terrainScale && state.taskRoute === 'scene' && !motion.matches) root.classList.add('wb-introducing');
  let displayedRise = 1;
  function displayTerrainScale(target) {
    const select = terrainScaleControl.select;
    const zero = select.options[0];
    if (!zero || zero.value !== '0') return;
    // The flat option carries the animated readout without adding selectable
    // intermediate presets. Restore its label as soon as the rise finishes.
    const counting = displayedRise < 1 && target != null;
    const text = counting ? Number((target * displayedRise).toFixed(2)) + '×' : '0×';
    if (zero.textContent !== text) zero.textContent = text;
    select.value = counting ? '0' : (target ?? '');
  }
  function presentIntro(frame, introSteps) {
    const previousRise = displayedRise;
    displayedRise = frame.rotating ? frame.rise : 1;
    if (terrainScaleControl && previousRise !== displayedRise) displayTerrainScale(terrainScale.read()?.value);
    if (frame.run !== introRun) {
      introRun = frame.run;
      lastStep = lastActivation = -1;
      delete root.dataset.introTerrainActive;
      pendingIntro.clear();
      if (frame.rotating) for (const key of introSteps) pendingIntro.add(key);
      notifyRenderer();
      render();
      lastCycle = -1;
      for (const node of introControls.values()) node.classList.remove('wb-arrived');
    }
    const presenting = frame.rotating && frame.step < introSteps.length;
    root.classList.toggle('wb-introducing',presenting);
    if (!frame.rotating) {
      if (pendingIntro.size) {
        pendingIntro.clear();
        notifyRenderer();
        render();
      }
      return;
    }
    while (lastStep < Math.min(frame.step,introSteps.length-1)) {
      const key = introSteps[++lastStep];
      const control = introControls.get(key);
      control?.classList.add('wb-arrived');
      if (control && control.getBoundingClientRect().bottom > panel.getBoundingClientRect().bottom)
        panel.scrollTop += control.getBoundingClientRect().bottom - panel.getBoundingClientRect().bottom + 12;
    }
    while (lastActivation < Math.min(frame.activatedStep,introSteps.length-1)) {
      const key = introSteps[++lastActivation];
      pendingIntro.delete(key);
      if (key === 'terrain') {
        root.dataset.introTerrainActive = 'true';
        terrainScaleControl?.element.classList.add('wb-arrived');
      }
      if (Object.hasOwn(BASE_MAP_DETAILS,key)) dispatch({type:'base-map/change',value:key});
      else if (layerRows.has(key)) dispatch({type:'overlay/change',overlay:key,value:true});
      notifyRenderer();
      render();
    }
    if (!presenting) {
      const cycle = frame.cycle;
      if (cycle !== lastCycle) {
        lastCycle = cycle;
        if (cycle === 0) panel.scrollTop = 0;
        dispatch({type:'base-map/change',value:['slope','surface','terrain','imagery'][cycle%4]});
      }
    }
  }

  function setPanel(open,returnTo = fromIntro(explore)) {
    if (open) panelReturn = returnTo;
    if (open) touchTools.open = false;
    panelPreference = open;
    render();
    if (!open) (panelReturn?.closest('[hidden]') ? fromIntro(explore) : panelReturn ?? fromIntro(explore)).focus();
    else (layout.detail === 'focused' ? back : panelTitle).focus();
  }

  function positionSelection(timestamp = performance.now()) {
    if (events.signal.aborted || scene.hidden || state.actualSessionBlend) return;
    if (bridge.readScale && timestamp >= nextScaleUpdate) {
      const current = bridge.readScale(rectBefore?.height);
      nextScaleUpdate = performance.now() + 100;
      if (Boolean(current) !== Boolean(shownScale) ||
          current && (current.metres !== shownScale?.metres || current.pixels !== shownScale?.pixels)) {
        shownScale = current;
        scale.hidden = !current;
        if (current) {
          const {metres,pixels} = current;
          scaleRule.style.inlineSize = `${pixels}px`;
          scaleText.textContent = metres >= 1000 ? `${metres/1000} km at focus` : `${metres} m at focus`;
        }
      }
    }
    if (!bridge.projectSelection || !state.selectedItem || !state.overlays.entities) return;
    updateAnnotation();
    const rect = getRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    annotation.project(bridge.projectSelection(state.selectedItem,state.renderedContext,timestamp),
      rect,visibleSceneRect(rect));
  }

  function updateAnnotation() {
    const display = customPresentation?.getTreatment?.();
    annotation.update({item:state.selectedItem,activeSurfaceId:state.renderedContext?.activeSurfaceId,supported:!!bridge.projectSelection,
      showPosition:!!bridge.projectSelection && !state.actualSessionBlend,
      entities:state.overlays.entities,additive:state.displayPreview === 'optical-additive' && !state.actualSessionBlend,
      backdrop:display?.backdrop});
  }

  function updateLayout() {
    if (activePointers.size) { layoutPending = true; return; }
    layoutPending = false;
    const visualViewport = window.visualViewport;
    const width = visualViewport?.width ?? window.innerWidth;
    const height = visualViewport?.height ?? window.innerHeight;
    viewport = {width,height};
    const focusWithinInspector = wantsPanel() && panel.contains(document.activeElement);
    if (focusWithinInspector) panelPreference = true;
    layout = sceneLayout({width,height,actualSessionBlend:state.actualSessionBlend,
      inputCapabilities: state.inputCapabilities, densityPreference: state.densityPreference});
    compactToolbar = layout.layoutClass === 'phone' && (width <= 500 || layout.shortHeight);
    state = reduce(state, {type: 'layout/change', value: layout.layoutClass});
    root.style.setProperty('--wb-viewport-height', `${height}px`);
    root.style.setProperty('--wb-phone-sheet-height', `${Math.floor(height * .45)}px`);
    render();
  }

  function renderMapLayers() {
    const {status, generation, aoi} = state.contextRequest;
    const current = mapContext?.generation === generation && mapContext.aoi === aoi ? mapContext : null;
    const imagery = state.baseMap === 'imagery' ? current?.imagery : null;
    const travel = state.overlays.travel ? current?.travel : null;
    const waiting = status === 'loading';
    const showingPrior = waiting && state.renderedContext !== null;
    const imageryState = imagery?.status ?? (waiting ? 'loading' : 'unavailable');
    const travelState = travel?.status ?? (waiting ? 'loading' : 'unavailable');
    const acquisition = imagery?.source?.acquisition_type;
    const year = imagery?.source?.acquisition_year;
    const photography = acquisition === 'aerial' ? 'Aerial photography' : acquisition === 'satellite' ? 'Satellite imagery' : 'Imagery';
    const capture = Number.isInteger(year) ? `Acquired ${year}` : 'Acquisition year unknown';
    const counts = travel?.counts;
    const noRoutes = counts && counts.road === 0 && counts.rail === 0 && counts.trail === 0;
    const imageryMessages = {
      off: 'Loading imagery…',
      loading: showingPrior ? 'Loading imagery for the requested place or budget…' : 'Loading imagery. Terrain is visible while it loads.',
      unavailable: 'Imagery unavailable for this place.',
      error: 'Imagery could not load. Showing Terrain. Switch base maps and reselect imagery to retry.',
      ready: `${photography} · ${capture}`,
    };
    const travelMessages = {
      off: 'Loading travel routes…', loading: 'Loading travel routes…',
      unavailable: 'Travel routes unavailable for this place.',
      error: 'Travel routes could not load. Turn them off and back on to retry.',
      ready: noRoutes ? 'No travel features in the source for this area.' :
        counts?.rail === 0 ? 'No rail features in the source for this area.' : 'Travel routes shown.',
    };
    const wantsImagery = state.baseMap === 'imagery';
    const wantsTravel = state.overlays.travel;
    const mode = BASE_MAP_DETAILS[effectiveMap()];
    if (baseMapTitle.textContent !== mode.title) baseMapInfo.scrollTop = 0;
    updateText(baseMapTitle, mode.title);
    updateText(baseMapDescription, mode.description);
    updateText(imageryInfo.notice, wantsImagery ? imageryMessages[imageryState] ?? '' : '');
    updateText(imageryInfo.resolution, imagery?.source ?
      `Native ${groundSampling(imagery.source.native_resolution_m)} · Display texture ${groundSampling(imagery.resolution_m)}` : '');
    updateText(imageryInfo.credit, mapCredit(imagery?.source));
    updateText(travelInfo.notice, wantsTravel ? travelMessages[travelState] ?? '' : '');
    updateText(travelInfo.credit, mapCredit(travel?.source));
    travelLegend.hidden = !wantsTravel || travelState !== 'ready' || !!noRoutes;
    resetMap.disabled = state.baseMap === 'terrain' && !wantsTravel;
  }

  function render() {
    if (introReplay) {
      introReplay.disabled = motion.matches || state.contextRequest.status !== 'ready';
      introReplay.title = motion.matches ? 'Unavailable while reduced motion is enabled' : '';
    }
    if (terrainScaleControl) {
      const current = terrainScale.read();
      const select = terrainScaleControl.select;
      const values = current?.values ?? [];
      if ([...select.options].map(option => option.value).join(',') !== values.join(',')) {
        select.replaceChildren(...values.map(value => element('option', {value}, `${value}×`)));
      }
      select.value = current?.value ?? '';
      displayTerrainScale(current?.value);
      select.disabled = !current || state.contextRequest.status !== 'ready';
    }
    if (!layout) return;
    const visible = wantsPanel();
    const focused = visible && layout.detail === 'focused';
    const orientationFocus = orientation.element.contains(document.activeElement) ? document.activeElement : null;
    const introFocus = document.activeElement === explore || document.activeElement === tour ? document.activeElement : null;
    const compactIntro = layout.layoutClass === 'phone' || layout.shortHeight;
    const phoneIntro = layout.layoutClass === 'phone' && !layout.shortHeight;
    const tinyPhone = phoneIntro && viewport.width <= 350;
    const headerIntro = layout.layoutClass === 'wide';
    const actionParent = compactIntro ? helpCard : headerIntro ? contextActions : sceneIntro;
    const infoParent = headerIntro ? sceneCaption : sceneIntro;
    const purposeParent = compactIntro ? helpCard : sceneInfo;
    const scaleParent = compactIntro ? sceneFrame : sceneInfo;
    if (introActions.parentNode !== actionParent) actionParent.append(introActions);
    if (sceneInfo.parentNode !== infoParent) infoParent.prepend(sceneInfo);
    if (purpose.parentNode !== purposeParent) purposeParent.prepend(purpose);
    if (scale.parentNode !== scaleParent) scaleParent.append(scale);
    const exploreParent = phoneIntro ? statusExplore : introActions;
    if (explore.parentNode !== exploreParent) exploreParent.append(explore);
    statusExplore.hidden = !phoneIntro;
    const sourceCaption = tinyPhone ? compactSourceLabel : sourceLabel;
    if (statusSource.textContent !== sourceCaption) statusSource.textContent = sourceCaption;
    compactPurpose.hidden = !phoneIntro || (tinyPhone && !guideOptions?.manual) || !compactSceneDescription;
    const resetParent = layout.layoutClass === 'phone' && layout.shortHeight ? helpCard : cameraTools;
    if (resetButton.parentNode !== resetParent) {
      const resetFocused = document.activeElement === resetButton;
      resetParent.insertBefore(resetButton,resetParent === cameraTools ? touchTools : presenterEntry);
      if (resetFocused) (resetParent === helpCard && !help.open ? helpSummary : resetButton).focus();
    }
    sceneIntro.hidden = headerIntro || compactIntro;
    introActions.hidden = state.taskRoute !== 'scene' || focused;
    if (introFocus && document.activeElement !== introFocus && state.taskRoute === 'scene' && !focused) {
      (help.contains(introFocus) && !help.open ? helpSummary : introFocus).focus();
    }
    Object.assign(root.dataset, {layout: layout.layoutClass, detail: layout.detail, detailVisible: String(visible),
      density: layout.density, short: String(layout.shortHeight),presenter:String(presenter)});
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
    baseMap.setValue(pendingIntro.has('terrain') ? '' : effectiveMap());
    renderMapLayers();
    radarSlider.value = state.radarSpeed;
    const radarLabel = state.radarSpeed === 0 ? 'Paused' : `${Math.abs(state.radarSpeed).toFixed(1)}× ${state.radarSpeed < 0 ? 'counterclockwise' : 'clockwise'}`;
    radarReadout.textContent = radarLabel;
    radarSlider.setAttribute('aria-valuetext', radarLabel);
    for (const [key, row] of layerRows) {
      const availability = sceneData.layers?.[key];
      row.input.checked = state.overlays[key] && !pendingIntro.has(key);
      if (row.rollout) {
        const expanded = row.input.checked;
        if (!expanded && row.rollout.contains(document.activeElement)) row.input.focus();
        row.rollout.inert = !expanded;
        row.rollout.setAttribute('aria-hidden', String(!expanded));
        row.rollout.dataset.expanded = String(expanded);
        row.input.setAttribute('aria-expanded', String(expanded));
      }
      row.input.disabled = key !== 'travel' && (availability?.state === 'unavailable' || availability?.state === 'loading');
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
    inspector.update(state.selectableItems,state.selectedItem,state.selectionNotice,{visible});
    touchTools.hidden = !state.inputCapabilities.touch && !state.inputCapabilities.coarsePointer;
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
    comparisons.update(sceneData,state);
    north.setAttribute('aria-pressed', String(northUp));
    exploreLabel.textContent = visible ? 'Hide features' : 'Show features';
    explore.setAttribute('aria-expanded', String(visible));
    back.hidden = !focused;
    scene.hidden = state.taskRoute !== 'scene';
    scene.inert = focused;
    panel.hidden = !visible;
    panel.inert = !visible;
    fitSheet.hidden = layout.detail !== 'sheet';
    orientationHome.hidden = compactToolbar;
    orientationInPanel.hidden = !compactToolbar;
    const orientationTarget = compactToolbar ? orientationInPanel : orientationHome;
    if (orientation.element.parentNode !== orientationTarget) {
      orientationTarget.append(orientation.element);
      viewLegend.classList.toggle('wb-visually-hidden', !compactToolbar);
      if (orientationFocus) (compactToolbar && !visible ? fromIntro(explore) : orientationFocus).focus();
    }
    assets.hidden = state.taskRoute !== 'assets';
    evidence.hidden = state.taskRoute !== 'evidence';
    const compactQuality = layout.layoutClass === 'phone' && layout.shortHeight;
    shortQuality.hidden = !compactQuality;
    statusBar.hidden = state.taskRoute !== 'scene' || compactQuality;
    const qualityTarget = compactQuality ? shortQuality : qualityHome;
    if (qualityGroup.parentNode !== qualityTarget) {
      const focusedControl = document.activeElement;
      qualityTarget.append(qualityGroup);
      if (qualityGroup.contains(focusedControl)) focusedControl.focus();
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
  const listen = (target, type, action, options = {}) => target?.addEventListener(type, action, {...options,signal: events.signal});
  const readInput = () => {
    state = reduce(state, {type: 'input/change', capabilities: {coarsePointer: coarse.matches,
      finePointer: window.matchMedia('(pointer: fine)').matches, keyboard: true, touch: navigator.maxTouchPoints > 0}});
    updateLayout();
  };
  listen(motion,'change',render);
  listen(root,'pointerdown',event => activePointers.add(event.pointerId),{capture:true});
  listen(canvas,'pointerdown',event => {
    if (activePointers.size > 1) {pointerStart = null;return;}
    if (event.button !== 0 || event.pointerType === 'touch' && touchMode !== 'select') return;
    pointerStart={id:event.pointerId,x:event.clientX,y:event.clientY};
  });
  listen(canvas,'pointermove',event => {
    if (pointerStart?.id === event.pointerId && Math.hypot(pointerStart.x-event.clientX,pointerStart.y-event.clientY) > 5) {
      tracksOverview=false;
      pointerStart = null;
    }
    if (event.pointerType === 'touch' && (touchMode !== 'select' || activePointers.size > 1)) tracksOverview=false;
  });
  listen(canvas,'wheel',() => {tracksOverview=false;});
  function finishPointer(event) {
    activePointers.delete(event.pointerId);
    if (!activePointers.size && layoutPending) updateLayout();
  }
  listen(window, 'pointerup', finishPointer);
  function cancelPointer(event) {
    if (pointerStart?.id === event.pointerId) pointerStart = null;
    finishPointer(event);
  }
  listen(window,'pointercancel',cancelPointer);
  listen(root,'lostpointercapture',cancelPointer);
  listen(window,'blur',() => {
    pointerStart = null;
    activePointers.clear();
    if (layoutPending) updateLayout();
  });
  listen(canvas,'pointerup',async event => {
    const start = pointerStart;
    pointerStart = null;
    if (!bridge.pick || start?.id !== event.pointerId || event.button !== 0 ||
        Math.hypot(start.x - event.clientX,start.y - event.clientY) > 5) return;
    const epoch = ++pickEpoch;
    const rendered = state.renderedContext;
    const selectionEpoch = state.selectionEpoch;
    const rect = getRect();
    try {
      const item = await bridge.pick({x: event.clientX - rect.left, y: event.clientY - rect.top, rect, rendered});
      if (!events.signal.aborted && epoch === pickEpoch && state.renderedContext === rendered &&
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
    if (root.querySelector('.wb-status-tip:popover-open')) return;
    if (help.open) {help.open = false;helpSummary.focus();event.preventDefault();return;}
    if (touchTools.open) {touchTools.open = false;touchToolsSummary.focus();event.preventDefault();return;}
    if (benchmark?.dismiss() || guide?.close()) {event.preventDefault();return;}
    if (presenter) {setPresenter(false);event.preventDefault();return;}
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
  mapContext = bridge.getMapContext?.();
  const unsubscribeMapContext = bridge.observeMapContext?.(snapshot => {
    if (!snapshot || snapshot.generation !== state.contextRequest.generation || snapshot.aoi !== state.aoi) return;
    mapContext = snapshot;
    renderMapLayers();
  });
  readInput();
  startLoad();
  return Object.freeze({presentIntro,dispatch,positionSelection,releaseSelectionForPan() {
    tracksOverview = false;
    pointerStart = null;
    pickEpoch++;
    if (state.selectedItem) selectItem(null);
  },getMapLabelViewport,getState:() => state,isSceneVisible:() => !scene.hidden,
    pauseExtraGraphics:() => extras.pauseGraphics?.(),destroy() {
    if (events.signal.aborted) return;
    events.abort();
    requestAbort?.abort();
    observer.disconnect();
    replayPanel.dispose();
    guide?.dispose();
    benchmark?.dispose();
    unsubscribeEvidence?.();
    unsubscribeMapContext?.();
    inspector.dispose?.();
    diagnostics.dispose();
    extras.destroy?.();
    customPresentation?.destroy?.();
    bridge.dispose?.();
    root.replaceChildren();
  }});
}
