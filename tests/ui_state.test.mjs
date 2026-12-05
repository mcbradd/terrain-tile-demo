import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createUiState, MAP_PREFERENCES_KEY, readMapPreferences, saveMapPreferences } from '../viewer/src/ui/state.js';
import { ANZA, GENERATOR, HELENS, LAPTOP, MOBILE, PLACE_ONLY, WORKSTATION, commitAction,
  evidenceAction, importedItem, publicItem, stateFixture } from './fixtures/ui_state.mjs';

const select = (reduce, state, id = GENERATOR, origin = 'public') =>
  reduce(state, { type: 'selection/change', item: { id, origin } });

const request = (reduce, state, aoi, contentProfile) => reduce(state, { type: 'content/request', aoi, contentProfile });

test('map preferences validate older and malformed values, persist choices, and reset independently', () => {
  const {initial, reduce, routes} = stateFixture();
  const values = new Map();
  const storage = {getItem: key => values.get(key), setItem: (key, value) => values.set(key, value)};
  const restore = value => {
    storage.setItem(MAP_PREFERENCES_KEY, value);
    return createUiState(routes, undefined, readMapPreferences(storage));
  };
  assert.equal(initial.baseMap, 'terrain');
  assert.equal(initial.overlays.travel, false);
  const older = restore('{"baseMap":"surface","overlays":{"contours":false}}');
  assert.equal(older.baseMap, 'surface');
  assert.equal(older.overlays.contours, true);
  assert.equal(older.overlays.travel, false);
  const invalid = restore('{"baseMap":"unsupported","overlays":{"travel":"true"}}');
  assert.equal(invalid.baseMap, 'terrain');
  assert.equal(invalid.overlays.travel, false);
  assert.equal(restore('corrupt').baseMap, 'terrain');
  assert.equal(readMapPreferences(undefined), null);

  let state = reduce(initial, {type:'base-map/change', value:'imagery'});
  state = reduce(state, {type:'overlay/change', overlay:'travel', value:true});
  state = reduce(state, {type:'overlay/change', overlay:'streams', value:true});
  state = request(reduce, state, HELENS, LAPTOP);
  saveMapPreferences(storage, state);
  assert.deepEqual(readMapPreferences(storage), {baseMap:'imagery', overlays:{travel:true}});
  const reloaded = createUiState(routes, undefined, readMapPreferences(storage));
  assert.equal(reloaded.baseMap, 'imagery');
  assert.equal(reloaded.overlays.travel, true);
  state = reduce(state, {type:'map/reset'});
  assert.equal(state.baseMap, 'terrain');
  assert.deepEqual(state.overlays, {...initial.overlays, streams:true});
  assert.equal(state.aoi, HELENS);
});

test('selection keeps its stable identity across destinations, while navigation supplies semantic focus requests', () => {
  const { initial, reduce, routes } = stateFixture();
  let state = reduce(initial, commitAction(initial));
  state = select(reduce, state);
  const scene = routes.historyEntry(state);
  const sceneFocus = state.focusRequest;
  const selected = state.selectedItem;
  state = reduce(state, { type: 'navigation/route', taskRoute: 'assets' });
  assert.strictEqual(state.selectedItem, selected);
  assert.deepEqual(state.focusRequest, { id: 1, target: 'route-heading', taskRoute: 'assets' });
  const assets = routes.historyEntry(state);
  assert.deepEqual(assets, { url: `/terrain-tile-demo/library/?aoi=${ANZA}&profile=${LAPTOP}&item=${GENERATOR}`,
    historyState: null });
  assert.deepEqual(sceneFocus, null);
  const assetFocus = state.focusRequest;
  state = reduce(state, { type: 'navigation/route', taskRoute: 'evidence', focusTarget: 'inspector-heading' });
  assert.equal(state.focusRequest.target, 'inspector-heading');
  assert.strictEqual(reduce(state, { type: 'focus/handled', id: assetFocus.id }), state);
  state = reduce(state, { type: 'focus/handled', id: state.focusRequest.id });
  assert.equal(state.focusRequest, null);
  assert.strictEqual(reduce(state, { type: 'focus/request', target: '#unsafe-selector' }), state);
  state = reduce(state, { type: 'navigation/restore', url: scene.url });
  assert.equal(state.taskRoute, 'scene');
  assert.strictEqual(state.selectedItem, selected);
  state = reduce(state, { type: 'navigation/restore', url: assets.url });
  assert.equal(state.taskRoute, 'assets');
  assert.strictEqual(state.selectedItem, selected);
});

test('bounds to the requested context and actual displayed surface through supersession and retry', () => {
  const { initial, reduce, routes } = stateFixture();
  let state = reduce(initial, commitAction(initial));
  state = select(reduce, state);
  const firstEvidence = evidenceAction(state, { triangles: 100, quality: 'valid' });
  state = reduce(state, firstEvidence);
  const first = state;
  assert.strictEqual(request(reduce, state, 'unknown_place', LAPTOP), state);
  assert.strictEqual(request(reduce, state, ANZA, 'unknown_budget'), state);
  state = request(reduce, state, ANZA, WORKSTATION);
  const lateCommit = commitAction(state);
  assert.equal(state.contentProfile, WORKSTATION);
  assert.equal(state.contextRequest.status, 'loading');
  assert.equal(state.renderedContext.contentProfile, LAPTOP);
  assert.strictEqual(state.renderedContext, first.renderedContext);
  assert.strictEqual(state.evidenceState, first.evidenceState);
  assert.equal(new URL(routes.historyEntry(state).url, 'https://example.test').searchParams.has('item'), false);

  state = request(reduce, state, ANZA, MOBILE);
  assert.strictEqual(reduce(state, lateCommit), state);
  assert.strictEqual(reduce(state, { ...lateCommit, type: 'content/fail', reason: 'late failure' }), state);
  assert.strictEqual(reduce(state, commitAction(state, { aoi: HELENS })), state);
  assert.strictEqual(reduce(state, commitAction(state, { items: undefined })), state);

  const failure = { ...commitAction(state), type: 'content/fail', reason: 'unavailable' };
  state = reduce(state, failure);
  assert.equal(state.contextRequest.status, 'failed');
  assert.equal(state.contextRequest.reason, 'unavailable');
  assert.strictEqual(state.evidenceState, first.evidenceState);
  assert.strictEqual(reduce(state, commitAction(state)), state);
  const nextGeneration = state.contextRequest.generation + 1;
  state = request(reduce, state, ANZA, MOBILE);
  assert.equal(state.contextRequest.generation, nextGeneration);
  assert.strictEqual(reduce(state, failure), state);

  const coarseCommit = commitAction(state, { coverage: 'refining', activeSurfaceId: 'coarse-surface' });
  state = reduce(state, coarseCommit);
  assert.equal(state.renderedContext.contentProfile, MOBILE);
  assert.equal(state.renderedContext.activeSurfaceId, 'coarse-surface');
  assert.equal(state.renderedContext.coverage, 'refining');
  assert.equal(state.selectedItem.id, GENERATOR);
  assert.equal(state.evidenceState, null);
  assert.strictEqual(reduce(state, firstEvidence), state);

  const coarseEvidence = evidenceAction(state, { triangles: 50, quality: 'refining' });
  state = reduce(state, coarseEvidence);
  const finerCommit = commitAction(state, { version: 2, activeSurfaceId: 'fine-surface', items: undefined });
  state = reduce(state, finerCommit);
  assert.equal(state.renderedContext.activeSurfaceId, 'fine-surface');
  assert.equal(state.renderedContext.coverage, 'settled');
  assert.equal(state.evidenceState, null);
  assert.strictEqual(reduce(state, coarseCommit), state);
  assert.strictEqual(reduce(state, coarseEvidence), state);
  assert.strictEqual(reduce(state, { ...coarseEvidence, renderVersion: 2 }), state);
  state = reduce(state, commitAction(state, { version: 3, activeSurfaceId: null, coverage: 'unavailable' }));
  assert.equal(state.renderedContext.coverage, 'unavailable');
  assert.strictEqual(reduce(state, evidenceAction(state, { quality: 'pass' })), state);
});

test('checks direct-link availability and replaces stale details across AOI and revision changes', () => {
  const { initial, reduce } = stateFixture(`?aoi=${ANZA}&profile=${LAPTOP}&item=${PLACE_ONLY}`);
  assert.equal(initial.selectedItem, null);
  let state = reduce(initial, commitAction(initial, { items: [publicItem(), publicItem(PLACE_ONLY)] }));
  assert.equal(state.selectedItem.id, PLACE_ONLY);
  state = request(reduce, state, HELENS, WORKSTATION);
  state = reduce(state, commitAction(state));
  assert.equal(state.selectedItem, null);
  assert.deepEqual(state.selectionNotice, { code: 'item-unavailable', recovery: ['item-list', 'previous-context'] });
  state = select(reduce, state);
  assert.equal(state.selectionNotice, null);
  assert.equal(state.selectedItem.details.triangles, 400);
  const oldEvidence = evidenceAction(state, { triangles: 400 });
  state = reduce(state, oldEvidence);
  const inventory = { type: 'selection/inventory', generation: state.renderedContext.generation, version: 2,
    items: [publicItem(GENERATOR, 2, 180)] };
  state = reduce(state, inventory);
  assert.equal(state.selectedItem.revision, 2);
  assert.deepEqual(state.selectedItem.details, { triangles: 180 });
  assert.equal(state.evidenceState, null);
  assert.strictEqual(reduce(state, oldEvidence), state);
  assert.strictEqual(reduce(state, { ...inventory, version: 1, items: [publicItem()] }), state);
  assert.strictEqual(reduce(state, { ...inventory, version: 3, generation: 1 }), state);

  state = request(reduce, state, ANZA, MOBILE);
  state = reduce(state, commitAction(state, { items: [publicItem(GENERATOR, 3, 100)] }));
  assert.equal(state.selectedItem.id, GENERATOR);
  assert.equal(state.selectedItem.revision, 3);
  const ambiguous = { ...inventory, generation: state.renderedContext.generation, version: 3,
    items: [publicItem(GENERATOR, 1), publicItem(GENERATOR, 2)] };
  state = reduce(state, ambiguous);
  assert.equal(state.selectedItem, null);
  assert.equal(state.selectionNotice.code, 'item-unavailable');
});

test('resolves an item in a restored cross-AOI link only after that request commits', () => {
  const { initial, reduce } = stateFixture();
  let state = reduce(initial, commitAction(initial, { items: [publicItem(PLACE_ONLY)] }));
  state = select(reduce, state, PLACE_ONLY);
  state = reduce(state, { type: 'navigation/restore', url: `report/?aoi=${HELENS}&item=${GENERATOR}` });
  assert.equal(state.taskRoute, 'evidence');
  assert.equal(state.aoi, HELENS);
  assert.equal(state.renderedContext.aoi, ANZA);
  assert.equal(state.selectedItem.id, PLACE_ONLY);
  state = reduce(state, commitAction(state, { items: [publicItem(GENERATOR, 2), publicItem(PLACE_ONLY)] }));
  assert.equal(state.selectedItem.id, GENERATOR);
  assert.equal(state.selectedItem.revision, 2);
  state = reduce(state, { type: 'navigation/restore', url: `?aoi=${HELENS}&item=nonexistent` });
  assert.equal(state.selectedItem, null);
  assert.equal(state.selectionNotice.code, 'item-unavailable');
});

test('local selections survive in-shell navigation but cannot enter public history, even on ID collision', () => {
  const { initial, reduce, routes } = stateFixture();
  let state = reduce(initial, commitAction(initial, { items: [publicItem(), importedItem] }));
  state = reduce(state, { type: 'replay/update', generation: state.renderedContext.generation,
    value: { track: importedItem, label: 'private-payload-sentinel' } });
  state = select(reduce, state, GENERATOR, 'imported');
  assert.equal(state.selectedItem.origin, 'imported');
  const selected = state.selectedItem;
  for (const taskRoute of ['assets', 'evidence', 'scene']) {
    state = reduce(state, { type: 'navigation/route', taskRoute });
    const history = routes.historyEntry(state);
    const encoded = JSON.stringify(history);
    assert.equal(encoded.includes('private-'), false);
    assert.equal(encoded.includes(GENERATOR), false);
    assert.equal(history.historyState, null);
    state = reduce(state, { type: 'navigation/restore', url: history.url });
    assert.equal(state.taskRoute, taskRoute);
    assert.strictEqual(state.selectedItem, selected);
  }
  const fresh = createUiState(routes, routes.historyEntry(state).url);
  const reloaded = reduce(fresh, commitAction(fresh));
  assert.equal(reloaded.selectedItem, null);
  assert.equal(reloaded.replayState, null);

  state = request(reduce, state, ANZA, MOBILE);
  state = reduce(state, commitAction(state, { items: [publicItem(), importedItem] }));
  assert.equal(state.selectedItem.origin, 'imported');
  assert.equal(state.replayState.label, 'private-payload-sentinel');
  state = request(reduce, state, HELENS, WORKSTATION);
  state = reduce(state, commitAction(state, { items: [publicItem(), importedItem] }));
  assert.equal(state.selectedItem, null);
  assert.equal(state.replayState, null);
});

test('a public link cannot resolve to a private item when no matching public entry exists', () => {
  const { initial, reduce, routes } = stateFixture(`?item=${GENERATOR}`);
  const state = reduce(initial, commitAction(initial, { items: [importedItem] }));
  assert.equal(state.selectedItem, null);
  assert.equal(state.selectionNotice.code, 'item-unavailable');
  assert.equal(routes.historyEntry(state).url.includes('item='), false);
});

test('private IDs do not need to use the public link alphabet', () => {
  const { initial, reduce, routes } = stateFixture();
  const id = 'local track:01';
  let state = reduce(initial, commitAction(initial, { items: [{ ...importedItem, id }] }));
  state = select(reduce, state, id, 'imported');
  assert.equal(state.selectedItem.id, id);
  assert.equal(routes.historyEntry(state).url.includes('item='), false);
});

test('independent axes do not change the content budget, measured evidence identity, or actual session blend', () => {
  const { initial, reduce } = stateFixture(`?profile=${MOBILE}`);
  let state = reduce(initial, commitAction(initial));
  assert.equal(state.displayPreview, 'flat-opaque');
  const evidence = { kind: 'fixture', id: 'reference-id' };
  state = reduce(state, evidenceAction(state, evidence));
  const actions = [
    { type: 'base-map/change', value: 'surface' },
    { type: 'overlay/change', overlay: 'streams', value: true },
    { type: 'display/preview', value: 'optical-additive' },
    { type: 'input/change', capabilities: { keyboard: true, coarsePointer: true, unsupported: true } },
    { type: 'layout/change', value: 'phone' },
    { type: 'density/change', value: 'comfortable' },
    { type: 'session/start', sessionId: 'xr1', blend: 'opaque' },
  ];
  const before = state;
  state = actions.reduce(reduce, state);
  assert.equal(state.contentProfile, MOBILE);
  assert.equal(state.baseMap, 'surface');
  assert.equal(state.overlays.streams, true);
  assert.equal(before.overlays.streams, false);
  assert.equal(state.inputCapabilities.coarsePointer, true);
  assert.equal(Object.hasOwn(state.inputCapabilities, 'unsupported'), false);
  assert.equal(state.layoutClass, 'phone');
  assert.equal(state.densityPreference, 'comfortable');
  assert.equal(state.actualSessionBlend, 'opaque');
  assert.equal(state.displayPreview, 'optical-additive');
  assert.strictEqual(state.evidenceState, evidence);
  assert.strictEqual(state.renderedContext, before.renderedContext);
  assert.strictEqual(reduce(state, { type: 'session/end', sessionId: 'other-session' }), state);
  state = reduce(state, { type: 'session/end', sessionId: 'xr1' });
  assert.equal(state.actualSessionBlend, null);
  assert.equal(state.displayPreview, 'optical-additive');
  assert.strictEqual(reduce(state, { type: 'overlay/change', overlay: '__proto__', value: true }), state);
  assert.strictEqual(reduce(state, { type: 'density/change', value: 'unsupported' }), state);
  assert.strictEqual(reduce(initial, { type: 'replay/update', value: {} }), initial);
  assert.strictEqual(reduce(initial, { type: 'selection/inventory', version: 1, items: [] }), initial);
});


test('a verified coarse frame defers public selection until the canonical inventory commits', () => {
  const {initial,reduce} = stateFixture(`?aoi=${ANZA}&profile=${LAPTOP}&item=${GENERATOR}`);
  let state = reduce(initial,commitAction(initial,{coverage:'refining',activeSurfaceId:'coarse',items:[]}));
  assert.equal(state.selectedItem,null);
  assert.equal(state.selectionNotice,null);
  assert.equal(state.pendingSelection.item.id,GENERATOR);
  state = reduce(state,commitAction(state,{coverage:'refining',activeSurfaceId:'coarse',version:2,items:undefined}));
  assert.equal(state.pendingSelection.item.id,GENERATOR);
  state = reduce(state,commitAction(state,{coverage:'settled',activeSurfaceId:'settled',version:3,items:[publicItem()]}));
  assert.equal(state.selectedItem.id,GENERATOR);
  assert.equal(state.pendingSelection,null);
});
