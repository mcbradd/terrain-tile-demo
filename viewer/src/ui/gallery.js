import {parseReplay, replayAt} from '../replay.js';
import {button, element, hashDisclosure, status} from './components/controls.js';
import {createRouteCodec} from './routes.js';
import {drawGalleryTerrain} from './scene/gallery-terrain.js';
import {CONTENT_BUDGETS, mountWorkbench} from './workbench.js';

const PLACES = [['anza_borrego_01', 'Anza-Borrego'], ['st_helens_01', 'Mount St. Helens']];
const root = document.getElementById('component-gallery');
const canvas = element('canvas', {role: 'img', 'aria-label': 'Synthetic relief of an illustrative terrain tile'});
const SAMPLE = {id: 'ent_generator_portable_a', origin: 'public', revision: 1,
  details: {name: 'Portable generator', type: 'Asset fixture', coordinates: '−116.38642°, 33.26351°'}};
const fixtureEvidence = {
  resources: {tone: 'success', label: 'Resources within fixture limits'},
  quality: {tone: 'warning', label: 'Quality warning', detail: '5.0 px vs 4.0 px fixture threshold'},
  device: {tone: 'unavailable', label: 'Device timing unmeasured'},
};
const routes = createRouteCodec({
  baseUrl: new URL('.', import.meta.url).href, defaultAoi: PLACES[0][0],
  places: Object.fromEntries(PLACES.map(([id]) => [id, {
    profiles: CONTENT_BUDGETS.map(([profile]) => profile), defaultProfile: 'integrated_laptop',
  }])),
});

let drawRequest = 0;
let appearance = {};
let topView = false;
let northUp = false;
function scheduleDraw() {
  if (drawRequest) return;
  drawRequest = requestAnimationFrame(() => {
    drawRequest = 0;
    if (appearance.renderedContext) drawGalleryTerrain(canvas, {aoi: appearance.renderedContext.aoi,
      mode: appearance.baseMap, overlays: appearance.overlays, topView, northUp});
  });
}

const bridge = {
  loadContext(request, {signal, publish}) {
    const timer = window.setTimeout(() => {
      const activeSurfaceId = `gallery-${request.generation}`;
      const replayContext = fixtureReplayContext(request.aoi);
      publish({version: 1, coverage: 'settled', items: [SAMPLE], activeSurfaceId,
        evidence: {...fixtureEvidence, activeSurfaceId}, replayContext,
        syntheticReplay: fixtureReplay(replayContext)});
    }, request.generation === 1 ? 0 : 320);
    signal.addEventListener('abort', () => window.clearTimeout(timer), {once: true});
  },
  resize: scheduleDraw,
  fit: scheduleDraw,
  updateScene(value) { appearance = value; scheduleDraw(); },
  view(action) {
    if (action.type === 'orientation') topView = action.value === 'top';
    if (action.type === 'north-up') northUp = action.enabled;
    scheduleDraw();
  },
  dispose() { cancelAnimationFrame(drawRequest); },
};

function section(id, title, summary, ...contents) {
  const heading = element('h1', {id: `${id}-heading`, tabindex: -1}, title);
  return element('section', {class: 'wb-route-page', 'aria-labelledby': heading.id},
    element('header', {}, heading, element('p', {class: 'wb-muted'}, summary)), ...contents);
}

function fixtureReplayContext(aoiId) {
  return {aoiId, crs: aoiId === PLACES[0][0] ? 'EPSG:32611' : 'EPSG:32610', verticalDatum: 'NAVD88',
    bounds: {x: [-10, 10], y: [-10, 10], z: [-10, 10]}};
}

function fixtureReplay(context) {
  const event = {sourceId: 'gallery', sequence: 1, entityId: 'synthetic-track', timestamp: '2026-01-01T12:00:00Z',
    payload: {x: -2, y: 5, z: 1, label: 'Illustrative service track'}};
  const {bounds, ...identity} = context;
  return parseReplay(JSON.stringify({version: 1, ...identity, units: 'm', events: [event]}), context);
}

function fixturePages({selectItem}) {
  const assets = section('assets', 'Assets', 'Component fixture · portable asset selection and record disclosure.',
    element('div', {class: 'wb-cards'}, element('article', {class: 'wb-card'},
      element('h2', {}, 'Portable generator with an extended service housing and weatherproof connector cover'),
      element('p', {class: 'wb-muted'}, 'Asset metadata fixture · revision 1'),
      button('Inspect generator', () => selectItem(SAMPLE), {variant: 'primary'}))));
  const assetDetails = element('section', {class: 'wb-card', hidden: true}, element('h2', {}, 'Selected feature'),
    element('dl', {}, element('dt', {}, 'Coordinates'), element('dd', {}, SAMPLE.details.coordinates),
      element('dt', {}, 'Elevation'), element('dd', {}, '−1.25 m (fixture)'), element('dt', {}, 'Revision'), element('dd', {}, '1')),
    hashDisclosure('2d119ed9e0e4ab583a3053afa47dd012ee5634fcb39d8abba86d805806942ee3'));
  assets.querySelector('.wb-cards').append(assetDetails);

  const dataset = fixtureReplay(fixtureReplayContext(PLACES[0][0]));
  const replay = replayAt(dataset, dataset.events[0].timeMs + 45000)[0];
  const validationStatus = element('div', {role: 'status'}, status('neutral', 'Ready to show a validation failure'));
  const recover = button('Show recovery', () => {
    validationStatus.replaceChildren(status('success', 'Corrected fixture state'));
    recover.disabled = true;
    validate.focus();
  }, {disabled: true});
  const validate = button('Show failure', () => {
    validationStatus.replaceChildren(status('failure', 'Validation failed', 'Fixture LOD triangle limit exceeded'));
    recover.disabled = false;
  }, {variant: 'primary'});
  const evidence = section('evidence', 'Evidence', 'Component fixtures · device and terrain acceptance remain unmeasured.',
    element('div', {class: 'wb-cards'},
      element('article', {class: 'wb-card'}, element('h2', {}, 'Quality and resources'),
        ...Object.values(fixtureEvidence).map(item => status(item.tone, item.label, item.detail))),
      element('article', {class: 'wb-card'}, element('h2', {}, 'Synthetic replay'),
        status(replay.freshness === 'stale' ? 'warning' : 'neutral', `Track ${replay.freshness}`,
          `${replay.ageMs / 1000} simulated seconds since last update`),
        element('p', {class: 'wb-muted'}, 'Clock state fixture using the replay contract.'),
        button('Export observation', null, {disabled: true, 'aria-describedby': 'no-observation'}),
        element('p', {class: 'wb-muted', id: 'no-observation'}, 'No device observation is available to export.')),
      element('article', {class: 'wb-card'}, element('h2', {}, 'Validation recovery'), validationStatus,
        element('div', {class: 'wb-card-actions'}, validate, recover),
        element('p', {class: 'wb-muted'}, 'Display-state fixture for the correction workflow.'))));
  return {assets, evidence, update(state) { assetDetails.hidden = state.selectedItem?.id !== SAMPLE.id; }};
}

mountWorkbench(root, {canvas, routes, places: PLACES, bridge, extraPages: fixturePages,
  name: 'Component gallery', compactName: 'Gallery', sceneDescription: 'Synthetic terrain · layout fixture',
  sourceLabel: 'Synthetic fixture', displayHint: 'Control fixture · physical readability unmeasured.'});
