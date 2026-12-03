import { createRouteCodec } from '../../viewer/src/ui/routes.js';
import { createUiReducer, createUiState } from '../../viewer/src/ui/state.js';

export const ANZA = 'anza_borrego_01';
export const HELENS = 'st_helens_01';
export const LAPTOP = 'integrated_laptop';
export const WORKSTATION = 'workstation';
export const MOBILE = 'mobile_ar';
export const BASE = 'https://example.test/terrain-tile-demo/';
export const GENERATOR = 'ent_generator_portable_a';
export const PLACE_ONLY = 'stream_anza';

export const publicItem = (id = GENERATOR, revision = 1, triangles = 400) => ({
  id, origin: 'public', revision, details: { triangles },
});
export const importedItem = {
  id: GENERATOR, origin: 'imported', revision: 1,
  details: { label: 'private-label-sentinel', filename: 'private-filename-sentinel.json' },
};

export function routeFixture(options = {}) {
  const profiles = [LAPTOP, WORKSTATION, MOBILE];
  return createRouteCodec({
    baseUrl: BASE,
    defaultAoi: ANZA,
    places: {
      [ANZA]: { profiles, defaultProfile: LAPTOP },
      [HELENS]: { profiles, defaultProfile: WORKSTATION },
    },
    ...options,
  });
}

export function stateFixture(url) {
  const routes = routeFixture();
  return { routes, reduce: createUiReducer(routes), initial: createUiState(routes, url) };
}

export function commitAction(state, overrides = {}) {
  const { aoi, contentProfile, generation } = state.contextRequest;
  return {
    type: 'content/commit', aoi, contentProfile, generation, version: 1,
    activeSurfaceId: `surface-${generation}`, coverage: 'settled', items: [publicItem()],
    ...overrides,
  };
}

export function evidenceAction(state, value) {
  const { generation, version, activeSurfaceId } = state.renderedContext;
  return {
    type: 'evidence/update', value, generation, renderVersion: version, activeSurfaceId,
    selectionEpoch: state.selectionEpoch,
  };
}
