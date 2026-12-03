import {button, element, hashDisclosure, status} from '../components/controls.js';
import {assetUrl} from '../assets/files.js';
import {releaseStatus} from '../release_status.js';
import {evidenceStatus} from '../scene/inspector.js';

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

function contextLink(base,path,context,label,{newTab = false} = {}) {
  if (typeof path !== 'string' || !path) return '';
  try {
    const url = new URL(path, base);
    url.searchParams.set('aoi', context.aoi);
    url.searchParams.set('profile', context.profile);
    if (context.publicSelection) url.searchParams.set('item', context.publicSelection);
    if (url.origin === new URL(base).origin && url.pathname.startsWith(new URL(base).pathname)) {
      return element('a',{href:url.href,target:newTab?'_blank':null,rel:newTab?'noopener':null},
        label + (newTab ? ' (new tab)' : ''));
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

function workflowDiagram(base,value,records = []) {
  if (!Array.isArray(value?.nodes) || !Array.isArray(value?.edges)) return '';
  const nodes = new Map(value.nodes.filter(row => row?.id != null && typeof row.title === 'string')
    .map(row => [row.id,row.title]));
  const sources = new Map(records.filter(record => typeof record.artifact === 'string').map(record =>
    [record.artifact.split('/').at(-1).replace(/\.json$/,''),record.artifact]));
  const edges = value.edges.filter(row => nodes.has(row?.from) && nodes.has(row?.to) && typeof row.operation === 'string');
  if (!edges.length) return '';
  return element('details',{class:'wb-disclosure'},element('summary',{},'Perforce workflow diagram'),
    element('ol',{},...edges.map(row => element('li',{},nodes.get(row.from) + ' → ' + nodes.get(row.to),
      element('p',{},row.operation + (row.change ? ' · changelist ' + row.change : '')),
      row.record ? link(base,sources.get(row.record),'Open record') : ''))));
}

/** Render public evidence projections supplied by W02/W04/W07/W08/W12. */
export function createEvidencePage({projectBase,loadEvidence,loadWorkflow,reportPath = () => 'report/technical.html',
  unityPath,videoPath,localBenchmarkPath,localBenchmarkAction} = {}) {
  let currentKey;
  let pending;
  let requestedSection;
  let currentNotice;
  let currentProvenance = null;
  const heading = element('h1', {id: 'evidence-heading', tabindex: -1}, 'Evidence');
  const summary = element('p', {class: 'wb-muted'});
  const shortcuts = element('nav', {class: 'wb-tool-group', 'aria-label': 'Evidence routes'});
  const content = element('div',{class:'wb-evidence-sections'});
  const renderFacts = element('article',{class:'wb-card wb-evidence-current'});
  const provenance = element('article',{class:'wb-card wb-evidence-provenance'});
  const page = element('section', {class: 'wb-route-page wb-evidence-page', 'aria-labelledby': heading.id},
    element('header',{},heading,summary,shortcuts),renderFacts,provenance,content);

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

  function render(context,envelope,workflows) {
    const matches = envelope?.schema === 1 && envelope.aoi === context.aoi && envelope.profile === context.profile &&
      /^[a-f0-9]{64}$/.test(envelope.contentId);
    const source = matches ? envelope : null;
    const values = source?.observations ?? [];
    const observations = element('section', {class: 'wb-cards'}, ...(values.length ? values.map(item =>
      observationCard(projectBase, source, context, item)) : [element('article', {class: 'wb-card'}, element('h2', {}, 'Current observations'),
      status('unavailable', 'No matching evidence records'))]));
    const revisions = workflow(projectBase,'Asset revision history','asset-revision-history',
      workflows?.revisionHistory ?? source?.revisionHistory);
    const perforce = workflow(projectBase,'Perforce workflow','perforce-workflow',
      workflows?.perforceWorkflow ?? source?.perforceWorkflow);
    if (workflows?.scope && typeof workflows.scope === 'string') perforce.prepend(element('p',{class:'wb-muted'},workflows.scope));
    perforce.append(workflowDiagram(projectBase,workflows?.perforceDiagram,workflows?.perforceWorkflow));
    content.replaceChildren(observations,releaseCard(source?.release),revisions,perforce);
    if (requestedSection) reveal(requestedSection);
  }

  async function load(context) {
    pending?.abort();
    pending = new AbortController();
    const {signal} = pending;
    if (!loadEvidence && !loadWorkflow) {render(context);return;}
    content.replaceChildren(status('loading','Loading evidence'));
    const tasks = [loadEvidence?.(context,{signal}),loadWorkflow?.({signal})].map(task => Promise.resolve(task));
    const [evidence,workflows] = await Promise.allSettled(tasks);
    if (signal.aborted) return;
    const workflowData = workflows.status === 'fulfilled' && workflows.value?.schema === 1 ? workflows.value : null;
    render(context,evidence.status === 'fulfilled' ? evidence.value : null,workflowData);
    if ([evidence,workflows].some(result => result.status === 'rejected')) {
      content.append(status('failure','Some evidence downloads are unavailable'),button('Retry evidence',() => load(context)));
    }
  }

  return {element:page,reveal,update(state,sceneData) {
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
    const activeReceipt = state.evidenceState?.activeSurfaceId === context.surfaceId ? state.evidenceState : null;
    if (activeReceipt !== currentNotice) {
      currentNotice = activeReceipt;
      renderFacts.replaceChildren(element('h2',{},'Rendered scene'),
        evidenceStatus(activeReceipt?.quality,'Current quality unavailable'),
        evidenceStatus(activeReceipt?.resources,'Resource evidence unavailable'),
        evidenceStatus(activeReceipt?.device,'Device timing unmeasured'),
        /^[a-f0-9]{64}$/.test(context.surfaceId ?? '') ? hashDisclosure(context.surfaceId) : '');
    }
    const source = sceneData?.provenance;
    if (source !== currentProvenance) {
      currentProvenance = source;
      const fields = source ? [['Elevation product',source.product],['Source date',source.sourceDate],['Retrieved',source.retrieved],
        ['Horizontal CRS',source.horizontalCrs],['Horizontal units',source.horizontalUnits],['Vertical datum',source.verticalDatum],
        ['Vertical units',source.verticalUnits],['Cell spacing',source.cellSpacing],['NoData policy',source.noDataPolicy],
        ['Transform history',source.transformHistory],['Source uncertainty',source.sourceUncertainty],['Coordinate check',source.coordinateCheck],
        ['Mesh approximation',source.meshApproximation]] : [];
      provenance.replaceChildren(element('h2',{},'Source and provenance'),...(fields.length ?
        [element('dl',{},...fields.flatMap(([label,value]) => [element('dt',{},label),element('dd',{},value ?? 'Unavailable')]))] :
        [status('unavailable','Context source details unavailable')]));
    }
    summary.textContent = `${aoi} · ${profile}${requested ? ' · showing the rendered context while the requested context loads' : ''}`;
    const key = JSON.stringify(context);
    if (currentKey === key) return;
    currentKey = key;
    shortcuts.replaceChildren(contextLink(projectBase, reportPath(aoi), context, 'Full report'),
      link(projectBase, 'gallery/', 'Component gallery'),
      unityPath ? contextLink(projectBase,unityPath,context,'Unity companion',{newTab:true}) : '',
      videoPath ? contextLink(projectBase,videoPath,context,'Walkthrough and transcript',{newTab:true}) : '',
      localBenchmarkAction ? button('Run and export a local benchmark',event => localBenchmarkAction(event.currentTarget),{id:'wb-open-benchmark'}) :
        contextLink(projectBase,localBenchmarkPath,context,'Run and export a local benchmark'),
      sectionLink('asset-revision-history','Asset revision history'),sectionLink('perforce-workflow','Perforce workflow'));
    load(context);
  }};
}
