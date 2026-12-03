import {parseReplay, replayAt} from '../replay.js';
import {button, checkRow, choices, element, hashDisclosure, selectField, status} from './components/controls.js';
import {createRouteCodec} from './routes.js';
import {createUiReducer, createUiState} from './state.js';
import {drawGalleryTerrain} from './scene/gallery-terrain.js';
import {sceneLayout} from './scene/layout.js';

const PLACES = [['anza_borrego_01', 'Anza-Borrego'], ['st_helens_01', 'Mount St. Helens']];
const budgets = [['workstation', 'Workstation content budget'], ['integrated_laptop', 'Laptop content budget'],
  ['mobile_ar', 'Mobile AR content budget']];
const previews = [['flat-opaque', 'Flat opaque'], ['opaque-xr', 'Opaque immersive XR preview'],
  ['video-passthrough', 'Video-passthrough preview'], ['optical-additive', 'Optical additive preview']];
const SAMPLE = {id: 'ent_generator_portable_a', origin: 'public', revision: 1};
const shell = document.getElementById('component-gallery');
const routes = createRouteCodec({
  baseUrl: new URL('.', import.meta.url).href, defaultAoi: PLACES[0][0],
  places: Object.fromEntries(PLACES.map(([id]) => [id, {
    profiles: budgets.map(([profile]) => profile), defaultProfile: 'integrated_laptop',
  }])),
});
const reduce = createUiReducer(routes);
let state = createUiState(routes);
let layout;
let panelPreference = null;
let topView = false;
let northUp = false;
let compactToolbar = false;
let pointerActive = false;
let layoutPending = false;
let drawRequest = 0;

function send(action) {
  state = reduce(state, action);
  render();
}

function commitFixture(request) {
  send({type: 'content/commit', ...request, version: 1, coverage: 'settled', items: [SAMPLE],
    activeSurfaceId: `gallery-${request.generation}`});
}

function changeTerrain(aoi, contentProfile) {
  const previousRequest = state.contextRequest;
  send({type: 'content/request', aoi, contentProfile});
  const request = state.contextRequest;
  if (request !== previousRequest) window.setTimeout(() => commitFixture(request), 320);
}

const routeButtons = new Map([['scene', 'Scene'], ['assets', 'Assets'], ['evidence', 'Evidence']].map(([id, label]) =>
  [id, button(label, () => send({type: 'navigation/route', taskRoute: id}))]));
const navigation = element('nav', {class: 'wb-nav', 'aria-label': 'Workbench'}, ...routeButtons.values());
const picker = selectField('Place', PLACES, state.aoi, aoi => changeTerrain(aoi, state.contentProfile));
picker.element.classList.add('wb-place-select');
const header = element('header', {class: 'wb-context'},
  element('span', {class: 'wb-context-brand'}, element('span', {class: 'wb-context-mark', 'aria-hidden': 'true'}),
    element('span', {class: 'wb-brand-wide'}, 'Component gallery'), element('span', {class: 'wb-brand-compact'}, 'Gallery')),
  navigation, element('div', {class: 'wb-context-actions'}, picker.element));

const heading = element('h1', {tabindex: -1});
const canvas = element('canvas', {class: 'wb-terrain', role: 'img',
  'aria-label': 'Synthetic relief of an illustrative terrain tile'}, 'Synthetic relief of an illustrative terrain tile');
const fit = button('Fit', scheduleDraw);
const north = button('', () => { northUp = !northUp; render(); }, {'aria-pressed': 'false', 'aria-label': 'North-up'});
north.append(element('span', {class: 'wb-north-wide', 'aria-hidden': 'true'}, 'North-up'),
  element('span', {class: 'wb-north-compact', 'aria-hidden': 'true'}, 'N'));
const orientation = choices('View', 'orientation', [['perspective', 'Perspective'], ['top', 'Top']], 'perspective', value => {
  topView = value === 'top';
  scheduleDraw();
});
const viewLegend = orientation.element.querySelector('legend');
viewLegend.classList.add('wb-visually-hidden');
const orientationHome = element('div', {}, orientation.element);
const orientationInPanel = element('div', {hidden: true});
const layers = button('Layers', () => setPanel(!panelOpen()), {'aria-controls': 'gallery-layers'});
const loadStatus = element('div', {class: 'wb-loading', role: 'status'});
const scene = element('section', {class: 'wb-scene', 'aria-labelledby': 'gallery-place-heading'},
  element('header', {class: 'wb-scene-title'}, heading,
    element('p', {class: 'wb-muted'}, 'Synthetic terrain · layout fixture'), loadStatus),
  canvas, element('div', {class: 'wb-scene-controls'},
    element('div', {class: 'wb-tool-group'}, layers, fit, north), orientationHome));
heading.id = 'gallery-place-heading';

const panelTitle = element('h2', {id: 'gallery-layers-heading', tabindex: -1}, 'Scene controls');
const back = button('Close', () => setPanel(false));
const baseMap = choices('Base map', 'base-map', [['terrain', 'Terrain'], ['slope', 'Slope'], ['surface', 'Surface']],
  state.baseMap, value => send({type: 'base-map/change', value}));
const layerRows = [['contours', 'Contours'], ['grid', 'Grid'], ['streams', 'Streams'], ['entities', 'Entities'], ['scatter', 'Scatter']]
  .map(([id, label]) => [id, checkRow(label, id, (overlay, value) => send({type: 'overlay/change', overlay, value}))]);
const budget = selectField('Content budget', budgets, state.contentProfile, profile => changeTerrain(state.aoi, profile));
const preview = selectField('Display preview', previews, state.displayPreview, value => send({type: 'display/preview', value}));
const theme = selectField('Theme', [['dark', 'Dark studio'], ['light', 'Light mineral']], 'dark', value => {
  document.documentElement.dataset.theme = value;
});
const density = selectField('Density', [['auto', 'Automatic'], ['compact', 'Compact'], ['comfortable', 'Comfortable']],
  state.densityPreference, value => { send({type: 'density/change', value}); updateLayout(); });
const displayNote = element('p', {class: 'wb-muted'}, 'Control fixture · physical readability unmeasured.');
const panel = element('aside', {id: 'gallery-layers', class: 'wb-detail', 'aria-labelledby': 'gallery-layers-heading'},
  element('header', {class: 'wb-detail-head'}, panelTitle, back),
  element('div', {class: 'wb-detail-content'}, orientationInPanel, baseMap.element,
    element('section', {class: 'wb-layer-list'}, element('h2', {}, 'Layers'), ...layerRows.map(([, row]) => row.element)),
    element('section', {class: 'wb-settings', 'aria-label': 'Presentation settings'}, budget.element,
      preview.element, displayNote, theme.element, density.element)));

function section(id, title, summary, ...contents) {
  const label = element('h1', {id: `${id}-heading`, tabindex: -1}, title);
  return {label, page: element('section', {class: 'wb-route-page', 'aria-labelledby': label.id},
    element('header', {}, label, element('p', {class: 'wb-muted'}, summary)), ...contents)};
}

const selectAsset = button('Inspect generator', () => send({type: 'selection/change', item: SAMPLE}), {variant: 'primary'});
const assetDetails = element('section', {class: 'wb-card', hidden: true}, element('h2', {}, 'Selected feature'),
  element('dl', {}, element('dt', {}, 'Coordinates'), element('dd', {}, '−116.38642°, 33.26351°'),
    element('dt', {}, 'Elevation'), element('dd', {}, '−1.25 m (fixture)'), element('dt', {}, 'Revision'), element('dd', {}, '1')),
  hashDisclosure('2d119ed9e0e4ab583a3053afa47dd012ee5634fcb39d8abba86d805806942ee3'));
const assets = section('assets', 'Assets', 'Component fixture · portable asset selection and record disclosure.',
  element('div', {class: 'wb-cards'}, element('article', {class: 'wb-card'},
    element('h2', {}, 'Portable generator with an extended service housing and weatherproof connector cover'),
    element('p', {class: 'wb-muted'}, 'Asset metadata fixture · revision 1'), selectAsset), assetDetails));

function replayExample() {
  const context = {aoiId: 'anza_borrego_01', crs: 'EPSG:32611', verticalDatum: 'NAVD88',
    bounds: {x: [-10, 10], y: [-10, 10], z: [-10, 10]}};
  const timestamp = '2026-01-01T12:00:00Z';
  const event = {sourceId: 'gallery', sequence: 1, entityId: 'synthetic-track', timestamp,
    payload: {x: -2, y: 5, z: 1}};
  const {bounds, ...identity} = context;
  const dataset = parseReplay(JSON.stringify({version: 1, ...identity, units: 'm', events: [event]}), context);
  return replayAt(dataset, Date.parse(timestamp) + 45000)[0];
}

const replay = replayExample();
const validationStatus = element('div', {role: 'status'}, status('neutral', 'Ready to show a validation failure'));
const recover = button('Show recovery', () => {
  validationStatus.replaceChildren(status('success', 'Corrected fixture state'));
  recover.disabled = true;
  validate.focus();
});
recover.disabled = true;
const validate = button('Show failure', () => {
  validationStatus.replaceChildren(status('failure', 'Validation failed', 'Fixture LOD triangle limit exceeded'));
  recover.disabled = false;
}, {variant: 'primary'});
const evidence = section('evidence', 'Evidence', 'Component fixtures · these states do not certify this device or terrain.',
  element('div', {class: 'wb-cards'},
    element('article', {class: 'wb-card'}, element('h2', {}, 'Quality and resources'),
      status('success', 'Resources within fixture limits'), status('warning', 'Quality warning', '5.0 px vs 4.0 px threshold'),
      status('unavailable', 'Device timing unmeasured')),
    element('article', {class: 'wb-card'}, element('h2', {}, 'Synthetic replay'),
      status(replay.freshness === 'stale' ? 'warning' : 'neutral', `Track ${replay.freshness}`,
        `${replay.ageMs / 1000} simulated seconds since last update`),
      element('p', {class: 'wb-muted'}, 'Clock state fixture using the replay contract.'),
      button('Export observation', null, {disabled: true, 'aria-describedby': 'no-observation'}),
      element('p', {class: 'wb-muted', id: 'no-observation'}, 'No device observation is available to export.')),
    element('article', {class: 'wb-card'}, element('h2', {}, 'Validation recovery'), validationStatus,
      element('div', {class: 'wb-card-actions'}, validate, recover),
      element('p', {class: 'wb-muted'}, 'Display-state fixture. No asset bytes or Blender session are used.'))));

const quality = button('', () => send({type: 'navigation/route', taskRoute: 'evidence'}));
quality.append(status('warning', 'Quality warning'));
const statusBar = element('footer', {class: 'wb-status-bar'},
  element('div', {class: 'wb-status-cluster'}, quality,
    element('span', {class: 'wb-status-secondary'}, status('unavailable', 'Device timing unmeasured'))),
  element('span', {class: 'wb-status-source wb-muted'}, 'Synthetic fixture'));
const workspace = element('main', {class: 'wb-workspace'}, scene, panel, assets.page, evidence.page);
shell.append(header, workspace, statusBar);

function panelOpen() {
  return state.taskRoute === 'scene' && (panelPreference ?? layout?.detail === 'dock');
}

function setPanel(open) {
  panelPreference = open;
  render();
  if (!open) layers.focus();
  else if (layout.detail === 'focused') back.focus();
  else panelTitle.focus();
}

function updateLayout() {
  if (pointerActive) { layoutPending = true; return; }
  layoutPending = false;
  const viewport = window.visualViewport;
  const width = viewport?.width ?? window.innerWidth;
  const height = viewport?.height ?? window.innerHeight;
  layout = sceneLayout({width, height, actualSessionBlend: state.actualSessionBlend,
    inputCapabilities: state.inputCapabilities, densityPreference: state.densityPreference});
  compactToolbar = layout.layoutClass === 'phone' && width <= 350;
  state = reduce(state, {type: 'layout/change', value: layout.layoutClass});
  shell.style.setProperty('--wb-viewport-height', `${height}px`);
  shell.style.setProperty('--wb-phone-sheet-height', `${Math.floor(height * .45)}px`);
  render();
}

function scheduleDraw() {
  if (drawRequest) return;
  drawRequest = requestAnimationFrame(() => {
    drawRequest = 0;
    if (!scene.hidden) drawGalleryTerrain(canvas, {aoi: state.renderedContext?.aoi ?? state.aoi,
      mode: state.baseMap, overlays: state.overlays, topView, northUp});
  });
}

function render() {
  if (!layout) return;
  const visible = panelOpen();
  const focused = visible && layout.detail === 'focused';
  const orientationFocus = orientation.element.contains(document.activeElement) ? document.activeElement : null;
  shell.dataset.layout = layout.layoutClass;
  shell.dataset.detail = layout.detail;
  shell.dataset.detailVisible = String(visible);
  shell.dataset.density = layout.density;
  shell.dataset.short = String(layout.shortHeight);
  for (const [id, control] of routeButtons) {
    if (id === state.taskRoute) control.setAttribute('aria-current', 'page');
    else control.removeAttribute('aria-current');
  }
  const place = PLACES.find(([id]) => id === state.renderedContext?.aoi)?.[1] ?? PLACES[0][1];
  heading.textContent = place;
  picker.select.value = state.aoi;
  budget.select.value = state.contentProfile;
  preview.select.value = state.displayPreview;
  baseMap.setValue(state.baseMap);
  for (const [key, row] of layerRows) row.input.checked = state.overlays[key];
  const loading = state.contextRequest.status === 'loading';
  const message = loading ? `Loading ${PLACES.find(([id]) => id === state.aoi)[1]} fixture` : '';
  if (loadStatus.textContent !== message) loadStatus.textContent = message;
  north.setAttribute('aria-pressed', String(northUp));
  layers.setAttribute('aria-expanded', String(visible));
  back.textContent = focused ? 'Back' : 'Close';
  scene.hidden = state.taskRoute !== 'scene' || focused;
  panel.hidden = !visible;
  orientationHome.hidden = compactToolbar;
  orientationInPanel.hidden = !compactToolbar;
  const orientationTarget = compactToolbar ? orientationInPanel : orientationHome;
  if (orientation.element.parentNode !== orientationTarget) {
    orientationTarget.append(orientation.element);
    viewLegend.classList.toggle('wb-visually-hidden', !compactToolbar);
    if (orientationFocus) (compactToolbar && !visible ? layers : orientationFocus).focus();
  }
  assets.page.hidden = state.taskRoute !== 'assets';
  evidence.page.hidden = state.taskRoute !== 'evidence';
  statusBar.hidden = state.taskRoute !== 'scene';
  assetDetails.hidden = state.selectedItem?.id !== SAMPLE.id;
  if (state.focusRequest) {
    const target = state.taskRoute === 'scene' ? (focused ? back : heading) :
      state.taskRoute === 'assets' ? assets.label : evidence.label;
    target.focus();
    state = reduce(state, {type: 'focus/handled', id: state.focusRequest.id});
  }
  scheduleDraw();
}

const coarse = window.matchMedia('(pointer: coarse)');
function readInput() {
  send({type: 'input/change', capabilities: {coarsePointer: coarse.matches,
    finePointer: window.matchMedia('(pointer: fine)').matches, keyboard: true, touch: navigator.maxTouchPoints > 0}});
  updateLayout();
}
shell.addEventListener('pointerdown', () => { pointerActive = true; });
function finishPointer() {
  pointerActive = false;
  if (layoutPending) updateLayout();
}
window.addEventListener('pointerup', finishPointer);
window.addEventListener('pointercancel', finishPointer);
window.addEventListener('blur', finishPointer);
shell.addEventListener('keydown', event => {
  if (event.key === 'Escape' && panelOpen() && event.target.tagName !== 'SELECT') setPanel(false);
});
window.addEventListener('resize', updateLayout);
window.visualViewport?.addEventListener('resize', updateLayout);
coarse.addEventListener('change', readInput);
new ResizeObserver(scheduleDraw).observe(canvas);
readInput();
commitFixture(state.contextRequest);
