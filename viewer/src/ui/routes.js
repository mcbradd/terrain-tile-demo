export const TASK_ROUTES = Object.freeze(['scene', 'assets', 'evidence']);
const EVIDENCE_SECTIONS = ['asset-revision-history','perforce-workflow'];

export function isEvidenceSection(value) {
  return EVIDENCE_SECTIONS.includes(value);
}

const ROUTE_PATHS = Object.freeze({ scene: '', assets: 'library/', evidence: 'report/' });
const STATIC_PATHS = new Map([
  ['', 'scene'], ['index.html', 'scene'],
  ['library', 'assets'], ['library/', 'assets'], ['library/index.html', 'assets'],
  ['report', 'evidence'], ['report/', 'evidence'], ['report/index.html', 'evidence'],
  ['report/health.html', 'evidence'], ['report/measurements.html', 'evidence'],
]);

export function isStableId(value) {
  return typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(value);
}

function routePath(path) {
  const taskRoute = STATIC_PATHS.get(path);
  if (taskRoute) return { taskRoute };
  const report = /^report\/([^/]+?)(?:\.html|\/(?:index\.html)?)?$/.exec(path);
  if (report && isStableId(report[1])) return { taskRoute: 'evidence', pathAoi: report[1] };
  return { taskRoute: 'scene', notice: 'unknown-route' };
}

function readQuery(url, key, notices) {
  const values = url.searchParams.getAll(key);
  if (values.length === 0) return undefined;
  if (values.length === 1 && isStableId(values[0])) return values[0];
  notices.add(`invalid-${key}`);
  return undefined;
}

function projectBase(baseUrl) {
  const base = new URL(baseUrl);
  if (!['http:', 'https:'].includes(base.protocol) || base.search || base.hash || base.username || base.password) {
    throw new TypeError('The workbench base must be an HTTP(S) directory URL.');
  }
  if (!base.pathname.endsWith('/')) base.pathname += '/';
  return base;
}

// Place capabilities come from the hosted catalog. Item availability is checked against the
// committed inventory by the state reducer, since the URL can arrive before that inventory.
export function createRouteCodec({ baseUrl, defaultAoi, places }) {
  const base = projectBase(baseUrl);
  const catalog = new Map(Object.entries(places).map(([aoi, { profiles, defaultProfile }]) => {
    if (!isStableId(aoi) || !profiles.every(isStableId) || !profiles.includes(defaultProfile)) {
      throw new TypeError('Each place must have supported profiles and a supported default.');
    }
    return [aoi, { profiles: new Set(profiles), defaultProfile }];
  }));
  if (!catalog.has(defaultAoi)) throw new TypeError('The default place must be in the hosted catalog.');

  function supportsContext(aoi, contentProfile) {
    return catalog.get(aoi)?.profiles.has(contentProfile) ?? false;
  }

  function fallback(notice) {
    return {
      taskRoute: 'scene', aoi: defaultAoi, contentProfile: catalog.get(defaultAoi).defaultProfile,
      selectedItem: null, notices: [notice],
    };
  }

  function read(address = base.href) {
    let url;
    try {
      url = new URL(address, base);
    } catch {
      return fallback('invalid-route');
    }
    const projectRoot = base.pathname.slice(0, -1);
    if (url.origin !== base.origin || url.username || url.password ||
        (url.pathname !== projectRoot && !url.pathname.startsWith(base.pathname))) {
      return fallback('outside-project');
    }

    const { taskRoute, pathAoi, notice } = routePath(url.pathname.slice(base.pathname.length));
    const notices = new Set();
    if (notice) notices.add(notice);
    const queryAoi = readQuery(url, 'aoi', notices);
    const wantedAoi = pathAoi ?? queryAoi;
    const aoi = catalog.has(wantedAoi) ? wantedAoi : defaultAoi;
    if (wantedAoi && wantedAoi !== aoi) notices.add('unsupported-aoi');
    if (pathAoi && queryAoi && pathAoi !== queryAoi) notices.add('report-aoi-conflict');

    const profile = readQuery(url, 'profile', notices);
    const contentProfile = supportsContext(aoi, profile) ? profile : catalog.get(aoi).defaultProfile;
    if (profile && profile !== contentProfile) notices.add('unsupported-profile');

    const id = readQuery(url, 'item', notices);
    const changedPlace = notices.has('unsupported-aoi') || notices.has('invalid-aoi') ||
      notices.has('report-aoi-conflict');
    const selectedItem = id && !changedPlace && !notice ? { id, origin: 'public' } : null;
    const fragment = url.hash.slice(1);
    const section = taskRoute === 'evidence' && isEvidenceSection(fragment) ? {evidenceSection:fragment} : {};
    return { taskRoute, aoi, contentProfile, selectedItem, notices: [...notices], ...section };
  }

  function historyEntry(state) {
    const taskRoute = TASK_ROUTES.includes(state.taskRoute) ? state.taskRoute : 'scene';
    const aoi = catalog.has(state.aoi) ? state.aoi : defaultAoi;
    const contentProfile = supportsContext(aoi, state.contentProfile)
      ? state.contentProfile : catalog.get(aoi).defaultProfile;
    const params = new URLSearchParams({ aoi, profile: contentProfile });
    const { selectedItem, renderedContext, contextRequest } = state;
    if (selectedItem?.origin === 'public' && isStableId(selectedItem.id) &&
        renderedContext?.aoi === aoi && renderedContext.contentProfile === contentProfile &&
        renderedContext.generation === contextRequest?.generation &&
        state.selectableItems?.includes(selectedItem)) {
      params.set('item', selectedItem.id);
    }
    // Never pass the in-memory store, focus metadata or replay contents to pushState/replaceState.
    const fragment = taskRoute === 'evidence' && isEvidenceSection(state.evidenceSection) ? '#' + state.evidenceSection : '';
    return { url: `${base.pathname}${ROUTE_PATHS[taskRoute]}?${params}${fragment}`, historyState: null };
  }

  return Object.freeze({ read, historyEntry, supportsContext });
}
