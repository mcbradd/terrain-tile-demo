import { isEvidenceSection, isStableId, TASK_ROUTES } from './routes.js';

export const UI_STATE_CONTRACT_VERSION = 1;
export const BASE_MAPS = Object.freeze(['terrain', 'slope', 'surface', 'imagery']);
export const MAP_PREFERENCES_KEY = 'terrain-workbench.map-preferences';
export const DISPLAY_PREVIEWS = Object.freeze(['flat-opaque', 'opaque-xr', 'video-passthrough', 'optical-additive']);
const SESSION_BLENDS = ['opaque', 'alpha-blend', 'additive'];
const LAYOUT_CLASSES = ['wide', 'medium', 'phone', 'spatial'];
const DENSITIES = ['auto', 'compact', 'comfortable'];
const COVERAGE_STATES = ['refining', 'settled', 'unavailable'];
const FOCUS_TARGETS = ['route-heading', 'place-picker', 'profile-picker', 'item-list', 'inspector-heading',
  'scene-return', 'guide-entry', 'xr-entry'];
const INPUTS = ['finePointer', 'coarsePointer', 'keyboard', 'touch', 'ray', 'hand'];
const DEFAULT_OVERLAYS = Object.freeze({ contours: true, grid: true, entities: true, streams: false, scatter: false, state: false, radar: true, travel: false });

export function readMapPreferences(storage) {
  try {
    return JSON.parse(storage.getItem(MAP_PREFERENCES_KEY));
  } catch {
    return null;
  }
}

export function saveMapPreferences(storage, {baseMap, overlays}) {
  try {
    storage.setItem(MAP_PREFERENCES_KEY, JSON.stringify({baseMap, overlays: {travel: overlays.travel}}));
  } catch { /* The current choices still work if storage is unavailable. */ }
}

function makeInputs(capabilities) {
  return Object.fromEntries(INPUTS.map((key) => [key, capabilities?.[key] === true]));
}

function request(generation, aoi, contentProfile) {
  return { generation, aoi, contentProfile, status: 'loading', reason: null };
}

export function createUiState(routes, address, preferences) {
  const route = routes.read(address);
  return {
    aoi: route.aoi,
    contentProfile: route.contentProfile,
    taskRoute: route.taskRoute,
    evidenceSection: route.evidenceSection ?? null,
    contextRequest: request(1, route.aoi, route.contentProfile),
    renderedContext: null,
    selectedItem: null,
    selectableItems: [],
    inventoryVersion: 0,
    selectionEpoch: 0,
    pendingSelection: route.selectedItem ? { item: route.selectedItem } : null,
    selectionNotice: null,
    routeNotices: route.notices,
    baseMap: BASE_MAPS.includes(preferences?.baseMap) ? preferences.baseMap : 'terrain',
    overlays: { ...DEFAULT_OVERLAYS, travel: preferences?.overlays?.travel === true },
    radarSpeed: 1,
    displayPreview: 'flat-opaque',
    actualSessionBlend: null,
    sessionId: null,
    inputCapabilities: makeInputs(),
    layoutClass: 'wide',
    densityPreference: 'auto',
    replayState: null,
    evidenceState: null,
    focusRequest: null,
    focusSequence: 0,
  };
}

function focus(state, target) {
  if (!FOCUS_TARGETS.includes(target)) return state;
  const id = state.focusSequence + 1;
  return { ...state, focusSequence: id, focusRequest: { id, target, taskRoute: state.taskRoute } };
}

function startContext(state, aoi, contentProfile, pendingSelection = null) {
  return {
    ...state, aoi, contentProfile, pendingSelection, selectionNotice: null,
    contextRequest: request(state.contextRequest.generation + 1, aoi, contentProfile),
  };
}

function copyItems(items) {
  return items.filter((item) => (item?.origin === 'public' && isStableId(item.id)) ||
      (item?.origin === 'imported' && typeof item.id === 'string' && item.id.length > 0))
    .map(({id,origin,revision,details,aliasOf,listLabel}) => ({
      id,origin,revision,details,
      ...(origin === 'public' && isStableId(aliasOf) ? {aliasOf} : {}),
      ...(origin === 'public' && typeof listLabel === 'string' ? {listLabel} : {}),
    }));
}

function select(state, wanted, canRestore = true) {
  const matches = wanted && canRestore
    ? state.selectableItems.filter((item) => item.id === wanted.id && item.origin === wanted.origin) : [];
  const selectedItem = matches.length === 1 ? matches[0] : null;
  const selectionNotice = wanted && !selectedItem ? {
    code: 'item-unavailable', recovery: ['item-list', 'previous-context'],
  } : null;

  if (selectedItem === state.selectedItem && !selectionNotice && !state.selectionNotice) return state;
  return {
    ...state, selectedItem, selectionNotice, selectionEpoch: state.selectionEpoch + 1, evidenceState: null,
  };
}

function restoreRoute(state, route) {
  const keepImported = !route.selectedItem && state.selectedItem?.origin === 'imported' &&
    state.renderedContext?.aoi === route.aoi;
  const requestedSelection = keepImported ? null : { item: route.selectedItem };
  const scoped = { ...state, taskRoute: route.taskRoute, routeNotices: route.notices,
    evidenceSection: route.evidenceSection ?? null };
  const focusRoute = next => route.evidenceSection ? next : focus(next, 'route-heading');

  if (route.aoi !== state.aoi || route.contentProfile !== state.contentProfile) {
    return focusRoute(startContext(scoped, route.aoi, route.contentProfile, requestedSelection));
  }
  if (state.renderedContext?.generation !== state.contextRequest.generation) {
    return focusRoute({ ...scoped, pendingSelection: requestedSelection });
  }
  return focusRoute(keepImported ? scoped : select(scoped, route.selectedItem));
}

function matchesRequest(current, action) {
  return current.generation === action.generation && current.aoi === action.aoi &&
    current.contentProfile === action.contentProfile;
}

function newerVersion(value, previous) {
  return Number.isSafeInteger(value) && value > previous;
}

// A coarse surface can commit before its selectable entities are resident.
function commitContext(state, action) {
  if (!matchesRequest(state.contextRequest, action) || state.contextRequest.status === 'failed') return state;
  const previous = state.renderedContext;
  const newContext = previous?.generation !== action.generation;
  const { aoi, contentProfile, generation, version, activeSurfaceId, coverage, items } = action;
  const validSurface = isStableId(activeSurfaceId) || (activeSurfaceId === null && coverage === 'unavailable');
  if (!newerVersion(version, newContext ? 0 : previous.version) || !validSurface ||
      !COVERAGE_STATES.includes(coverage) || (newContext && !Array.isArray(items))) return state;

  const changedPlace = previous && previous.aoi !== aoi;
  const wanted = state.pendingSelection ? state.pendingSelection.item : state.selectedItem;
  const canRestore = !changedPlace || wanted?.origin !== 'imported';
  const next = {
    ...state,
    contextRequest: { ...state.contextRequest, status: 'ready' },
    renderedContext: { aoi, contentProfile, generation, version, activeSurfaceId, coverage },
    replayState: changedPlace ? null : state.replayState,
    evidenceState: null,
  };
  if (!Array.isArray(items)) return {...next,pendingSelection:coverage === 'refining' ? state.pendingSelection : null};

  next.selectableItems = copyItems(items);
  if (newContext) next.inventoryVersion = 0;
  next.pendingSelection = null;
  if (coverage === 'refining' && wanted && canRestore &&
      !next.selectableItems.some(item => item.id === wanted.id && item.origin === wanted.origin)) {
    return {...next,selectedItem:null,selectionNotice:null,pendingSelection:{item:wanted},
      selectionEpoch:state.selectionEpoch + Number(state.selectedItem !== null)};
  }
  return select(next,wanted,canRestore);
}

function updateInventory(state, action) {
  if (!state.renderedContext || state.renderedContext.generation !== action.generation ||
      !newerVersion(action.version, state.inventoryVersion) || !Array.isArray(action.items)) return state;
  const next = { ...state, selectableItems: copyItems(action.items), inventoryVersion: action.version };
  return select(next, state.selectedItem);
}

const AXIS_ACTIONS = new Map([
  ['base-map/change', ['baseMap', BASE_MAPS]],
  ['display/preview', ['displayPreview', DISPLAY_PREVIEWS]],
  ['layout/change', ['layoutClass', LAYOUT_CLASSES]],
  ['density/change', ['densityPreference', DENSITIES]],
]);

function updateEvidence(state, action) {
  const rendered = state.renderedContext;
  if (!rendered || rendered.generation !== action.generation || rendered.version !== action.renderVersion ||
      !rendered.activeSurfaceId || rendered.activeSurfaceId !== action.activeSurfaceId ||
      state.selectionEpoch !== action.selectionEpoch) return state;
  return { ...state, evidenceState: action.value };
}

export function createUiReducer(routes) {
  return function reduceUiState(state, action) {
    const axis = AXIS_ACTIONS.get(action.type);
    if (axis) {
      const [key, values] = axis;
      return values.includes(action.value) && state[key] !== action.value ? { ...state, [key]: action.value } : state;
    }
    switch (action.type) {
      case 'navigation/route':
        return TASK_ROUTES.includes(action.taskRoute)
          ? focus({ ...state, taskRoute: action.taskRoute, evidenceSection: null }, action.focusTarget ?? 'route-heading') : state;
      case 'navigation/evidence-section':
        return state.taskRoute === 'evidence' && isEvidenceSection(action.section) && action.section !== state.evidenceSection
          ? { ...state, evidenceSection: action.section } : state;
      case 'navigation/restore':
        return restoreRoute(state, routes.read(action.url));
      case 'content/request': {
        const { aoi, contentProfile } = action;
        if (!routes.supportsContext(aoi, contentProfile)) return state;
        if (aoi === state.aoi && contentProfile === state.contentProfile && state.contextRequest.status !== 'failed') {
          return state;
        }
        return startContext(state, aoi, contentProfile);
      }
      case 'content/commit':
        return commitContext(state, action);
      case 'content/fail':
        if (!matchesRequest(state.contextRequest, action) || state.contextRequest.status !== 'loading') return state;
        return { ...state, contextRequest: { ...state.contextRequest, status: 'failed', reason: action.reason } };
      case 'selection/change':
        return select({ ...state, pendingSelection: null }, action.item);
      case 'selection/inventory':
        return updateInventory(state, action);
      case 'radar/speed':
        return Number.isFinite(action.value) && action.value >= -2 && action.value <= 2
          ? {...state, radarSpeed: Math.round(action.value * 10) / 10} : state;
      case 'overlay/change':
        if (!Object.hasOwn(state.overlays, action.overlay) || typeof action.value !== 'boolean' ||
            state.overlays[action.overlay] === action.value) return state;
        return { ...state, overlays: { ...state.overlays, [action.overlay]: action.value } };
      case 'map/reset':
        if (state.baseMap === 'terrain' && !state.overlays.travel) return state;
        return { ...state, baseMap: 'terrain', overlays: { ...state.overlays, travel: false } };
      case 'session/start':
        if (state.sessionId !== null || !isStableId(action.sessionId) || !SESSION_BLENDS.includes(action.blend)) return state;
        return { ...state, sessionId: action.sessionId, actualSessionBlend: action.blend };
      case 'session/end':
        if (state.sessionId === null || state.sessionId !== action.sessionId) return state;
        return { ...state, sessionId: null, actualSessionBlend: null };
      case 'input/change':
        return { ...state, inputCapabilities: makeInputs(action.capabilities) };
      case 'replay/update':
        return state.renderedContext && state.renderedContext.generation === action.generation
          ? { ...state, replayState: action.value } : state;
      case 'evidence/update':
        return updateEvidence(state, action);
      case 'focus/request':
        return focus(state, action.target);
      case 'focus/handled':
        return state.focusRequest && state.focusRequest.id === action.id ? { ...state, focusRequest: null } : state;
      default:
        return state;
    }
  };
}
