import {button, element, hashDisclosure, status} from '../components/controls.js';
import {assetUrl} from '../assets/files.js';
import {releaseStatus} from '../release_status.js';

const KINDS = {measured: 'Measured', deterministic_check: 'Deterministic check', agent_visual_review: 'Agent visual review',
  synthetic_fixture: 'Synthetic fixture', assumption: 'Assumption', historical: 'Historical observation', unavailable: 'Unavailable'};
const OUTCOMES = {pass: 'success', warn: 'warning', fail: 'failure', unavailable: 'unavailable', skipped: 'unavailable', informational: 'neutral'};
const ACTIONS = 'https://github.com/mcbradd/terrain-tile-demo/actions';

function link(base, path, label) {
  try {
    if (!path) return '';
    const directory = path.endsWith('/');
    const url = assetUrl(base, directory ? path.slice(0, -1) : path);
    if (directory) url.pathname += '/';
    return element('a', {href: url.href}, label);
  } catch { return ''; }
}

function contextLink(base, path, context, label) {
  if (typeof path !== 'string' || !path) return '';
  try {
    const url = new URL(path, base);
    url.searchParams.set('aoi', context.aoi);
    url.searchParams.set('profile', context.profile);
    if (context.publicSelection) url.searchParams.set('item', context.publicSelection);
    if (url.origin === new URL(base).origin && url.pathname.startsWith(new URL(base).pathname)) {
      return element('a', {href: url.href}, label);
    }
  } catch { /* Unavailable routes are left unlinked. */ }
  return '';
}

function time(value) {
  return value ? element('time', {datetime: value}, value) : '';
}

function releaseCard(input) {
  const card = element('article', {class: 'wb-card'}, element('h2', {}, 'Release status'));
  let release;
  try { release = input ? releaseStatus(input) : null; } catch { release = null; }
  if (!release) {
    card.append(status('unavailable', 'Current release verification unavailable'),
      element('a', {href: ACTIONS}, 'Authoritative Actions record'));
    return card;
  }
  const {viewed, lastVerified, latestAttempt} = release;
  const deploymentMatches = input.deployment?.releaseId === viewed.releaseId &&
    Number.isSafeInteger(input.deployment.generation) && input.deployment.generation > 0;
  const pending = deploymentMatches && input.deployment.state === 'pending';
  const verified = deploymentMatches && input.deployment.state === 'verified' && viewed.state === 'verified';
  card.append(element('section', {class: 'wb-evidence-release-row'}, element('h3', {}, 'Release you are viewing'),
    status(verified ? 'success' : 'neutral', verified ? 'Verified' : pending ? 'Verification pending' : 'Unverified'),
    hashDisclosure(viewed.releaseId)),
  element('section', {class: 'wb-evidence-release-row'}, element('h3', {}, 'Last verified release'), lastVerified
    ? element('div', {}, time(lastVerified.verifiedAt), hashDisclosure(lastVerified.releaseId)) : status('unavailable', 'No verified release record')),
  element('section', {class: 'wb-evidence-release-row'}, element('h3', {}, 'Latest attempt'),
    latestAttempt.state === 'current' ? status(OUTCOMES[latestAttempt.outcome] ?? 'neutral', latestAttempt.outcome.replaceAll('_', ' ')) :
      status('unavailable', latestAttempt.state === 'cached_stale' ? 'Latest attempt unavailable · last known result' : 'Latest attempt unavailable'),
    time(latestAttempt.capturedAt), element('p', {}, element('a', {href: release.actionsUrl}, 'Authoritative Actions record'))));
  return card;
}

function observationCard(base, envelope, context, input) {
  const record = input?.record;
  const heading = typeof input?.label === 'string' ? input.label : 'Observation';
  const card = element('article', {class: 'wb-card'}, element('h2', {}, heading));
  if (!record || record.schema !== 1 || !Object.hasOwn(KINDS, record.kind) || !Object.hasOwn(OUTCOMES, record.status) ||
      record.aoi !== context.aoi || record.profile !== context.profile || record.content_id !== envelope.contentId) {
    card.append(status('unavailable', 'No matching observation'));
    return card;
  }
  const surface = record.measurement_scope?.active_surface_id;
  const surfaceMatches = !context.surfaceId || surface === context.surfaceId;
  const current = input.applicability === 'current' && surfaceMatches;
  const matchesCurrentSource = current && !['synthetic_fixture', 'historical', 'unavailable', 'assumption'].includes(record.kind);
  const classification = current ? KINDS[record.kind] : `${KINDS[record.kind]} · reference only`;
  card.append(status(matchesCurrentSource ? OUTCOMES[record.status] : 'neutral', classification,
    matchesCurrentSource ? record.status : undefined));
  if (record.kind === 'unavailable' || !['current', 'historical', 'stale'].includes(input.applicability)) {
    card.append(status('unavailable', 'Current measurement unavailable'));
    return card;
  }
  const artifact = Array.isArray(record.artifacts) ? record.artifacts[0]?.path : undefined;
  const source = link(base, artifact, 'Source record');
  if (!source) {
    card.append(status('unavailable', 'Source record unavailable'));
    return card;
  }
  if (matchesCurrentSource && record.kind === 'measured') {
    const device = record.environment?.device;
    const browser = record.environment?.browser;
    card.append(element('p', {class: 'wb-muted'}, [device, browser && `${browser.name} ${browser.version}`, record.captured_utc]
      .filter(Boolean).join(' · ')));
  }
  const values = Object.entries(record.values ?? {}).filter(([, value]) => typeof value === 'number' && Number.isFinite(value));
  if (values.length) card.append(element('dl', {class: 'wb-evidence-values'}, ...values.flatMap(([key, value]) => {
    const unit = record.units?.[key] ? ` ${record.units[key]}` : '';
    const limit = record.thresholds?.[key];
    const threshold = Number.isFinite(limit?.limit) && ['<', '<=', '==', '>=', '>'].includes(limit.op)
      ? element('span', {class: 'wb-muted'}, ` · threshold ${limit.op} ${limit.limit}${unit}`) : '';
    return [element('dt', {}, key), element('dd', {}, `${value}${unit}`, threshold, ' ', link(base, artifact, 'Source'))];
  })));
  card.append(source);
  if (record.measurement_scope?.boundary) card.append(element('p', {class: 'wb-muted'}, `Measurement scope · ${record.measurement_scope.boundary}`));
  return card;
}

function workflow(base, name, id, rows) {
  const section = element('section', {id, class: 'wb-card'}, element('h2', {}, name));
  if (!Array.isArray(rows) || rows.length === 0) {
    section.append(status('unavailable', 'Workflow evidence unavailable'));
    return section;
  }
  section.append(element('p', {class: 'wb-muted'}, 'Read-only workflow evidence'), element('ol', {}, ...rows.map(row =>
    element('li', {}, element('strong', {}, row.label), row.detail ? element('p', {}, row.detail) : '',
      row.changelist ? element('p', {class: 'wb-muted'}, `Changelist ${row.changelist}`) : '',
      link(base, row.artifact, 'Inspect result'), row.digest ? hashDisclosure(row.digest) : ''))));
  return section;
}

/** Render public evidence projections supplied by W02/W04/W07/W08/W12. */
export function createEvidencePage({projectBase, loadEvidence, reportPath = () => 'report/technical.html',
  unityPath, videoPath, localBenchmarkPath} = {}) {
  let currentKey;
  let pending;
  let requestedSection;
  const heading = element('h1', {id: 'evidence-heading', tabindex: -1}, 'Evidence');
  const summary = element('p', {class: 'wb-muted'});
  const shortcuts = element('nav', {class: 'wb-tool-group', 'aria-label': 'Evidence routes'});
  const content = element('div', {class: 'wb-evidence-sections'});
  const page = element('section', {class: 'wb-route-page wb-evidence-page', 'aria-labelledby': heading.id},
    element('header', {}, heading, summary, shortcuts), content);

  function reveal(sectionId) {
    if (!['asset-revision-history','perforce-workflow'].includes(sectionId)) return;
    requestedSection = sectionId;
    const section = document.getElementById(sectionId);
    if (!section || !content.contains(section) || page.hidden) return;
    const title = section.querySelector('h2');
    title.tabIndex = -1;
    title.focus({preventScroll:true});
    section.scrollIntoView({block:'start'});
    requestedSection = null;
  }

  function sectionLink(id,label) {
    const url = new URL(location.href);
    url.hash = id;
    const control = element('a',{href:url.href},label);
    control.addEventListener('click',event => {event.preventDefault();reveal(id);});
    return control;
  }

  function render(context, envelope) {
    const matches = envelope?.schema === 1 && envelope.aoi === context.aoi && envelope.profile === context.profile &&
      /^[a-f0-9]{64}$/.test(envelope.contentId);
    const source = matches ? envelope : null;
    const values = source?.observations ?? [];
    const observations = element('section', {class: 'wb-cards'}, ...(values.length ? values.map(item =>
      observationCard(projectBase, source, context, item)) : [element('article', {class: 'wb-card'}, element('h2', {}, 'Current observations'),
      status('unavailable', 'No matching evidence records'))]));
    content.replaceChildren(observations, releaseCard(source?.release),
      workflow(projectBase, 'Asset revision history', 'asset-revision-history', source?.revisionHistory),
      workflow(projectBase, 'Perforce workflow', 'perforce-workflow', source?.perforceWorkflow));
    if (requestedSection) reveal(requestedSection);
  }

  async function load(context) {
    pending?.abort();
    pending = new AbortController();
    const {signal} = pending;
    if (!loadEvidence) { render(context); return; }
    content.replaceChildren(status('loading', 'Loading evidence'));
    try {
      const envelope = await loadEvidence(context, {signal});
      if (!signal.aborted) render(context, envelope);
    } catch {
      if (!signal.aborted) content.replaceChildren(status('failure', 'Evidence download unavailable'),
        button('Retry evidence', () => load(context)));
    }
  }

  return {element:page,reveal,update(state) {
    if (state.taskRoute !== 'evidence') {
      pending?.abort();
      currentKey = null;
      return;
    }
    const aoi = state.renderedContext?.aoi ?? state.aoi;
    const profile = state.renderedContext?.contentProfile ?? state.contentProfile;
    const current = state.renderedContext?.generation === state.contextRequest.generation;
    const publicSelection = current && state.selectedItem?.origin === 'public' ? state.selectedItem.id : null;
    const context = {aoi, profile, publicSelection, surfaceId: state.renderedContext?.activeSurfaceId ?? null};
    const requested = aoi !== state.aoi || profile !== state.contentProfile;
    summary.textContent = `${aoi} · ${profile}${requested ? ' · showing the rendered context while the requested context loads' : ''}`;
    const key = JSON.stringify(context);
    if (currentKey === key) return;
    currentKey = key;
    shortcuts.replaceChildren(contextLink(projectBase, reportPath(aoi), context, 'Full report'),
      link(projectBase, 'gallery/', 'Component gallery'),
      unityPath ? contextLink(projectBase, unityPath, context, 'Unity companion') : '',
      videoPath ? contextLink(projectBase, videoPath, context, 'Walkthrough and transcript') : '',
      contextLink(projectBase, localBenchmarkPath, context, 'Run and export a local benchmark'),
      sectionLink('asset-revision-history','Asset revision history'),sectionLink('perforce-workflow','Perforce workflow'));
    load(context);
  }};
}
