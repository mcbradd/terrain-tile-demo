import {button, element, selectField, status} from '../components/controls.js';
import {isStableId} from '../routes.js';
import {assetDisplayName, assetUrl, fetchAsset, parseAssetJson} from './files.js';
import {createAssetStudio} from './studio.js';

const FILTERS = [['status', 'Lifecycle'], ['compatibility', 'Compatibility'], ['tag', 'Tag']];

function safeAsset(base, name) {
  try { return name ? assetUrl(base, name).href : null; } catch { return null; }
}

function catalogRows(rows, assetBase, projectBase) {
  if (!Array.isArray(rows)) throw new Error('Catalog records unavailable');
  return rows.filter(row => isStableId(row?.id)).map(row => ({
    id: row.id, title: assetDisplayName(row.id, row.title ?? row.name), class: row.class,
    revision: row.revision ?? row.version, current: row.current !== false,
    usage: row.usage_domain, lifecycle: typeof row.status === 'string' ? row.status : 'Published',
    tags: Array.isArray(row.tags) ? row.tags.filter(tag => typeof tag === 'string') : [],
    compatibility: typeof row.compatibility?.scene === 'boolean' ? (row.compatibility.scene ? 'Scene-compatible' : 'Inspection only') : null,
    descriptorUrl: safeAsset(assetBase, row.descriptor?.file ?? row.entity_json),
    descriptorDigest: row.descriptor?.sha256 ?? row.content_sha256,
    lod2Limit: row.lods?.find(lod => lod.n === 2)?.tris_max,
    thumbnail: safeAsset(assetBase, row.studio_thumbnail ?? row.thumbnail?.file ?? row.thumbnail),
    sourceUrl:safeAsset(projectBase,row.downloads?.source),
    sourceKind:row.downloads?.source_kind,
    sourceDigest:row.downloads?.source_sha256,
    sourceRefs: Array.isArray(row.source_refs) ? row.source_refs.filter(ref => typeof ref?.file === 'string') : [],
    validationUrl: safeAsset(projectBase, row.validation?.file),
    dependencies: Array.isArray(row.dependencies) ? row.dependencies : [],
    uses: [...(Array.isArray(row.direct_uses) ? row.direct_uses : []), ...(Array.isArray(row.transitive_uses) ? row.transitive_uses : [])],
    demonstration:row.demonstration,
  }));
}

function description(row) {
  return [row.class, row.usage === 'inspection_only' ? 'Inspection only' : '',
    row.revision !== undefined ? `Revision ${row.revision}` : ''].filter(Boolean).join(' · ');
}

function useText(value) {
  return value && ['asset','scene'].includes(value.type) && isStableId(value.id) ?
    `${value.type}: ${value.id}${Number.isSafeInteger(value.placement_count) ? ` · ${value.placement_count} placements` : ''}` : null;
}

/** Catalog and revision results come from an independent W07 producer. Catalog load is opt-in through Assets. */
export function createAssetsPage({projectBase, assetBase = new URL('data/entities/', projectBase), selectItem = () => {},
  loadCatalog = async ({signal}) => parseAssetJson(await fetchAsset(assetUrl(assetBase, 'library.json'), {signal})).entities,
  loadRevisions,loadBlenderEvidence,loadBlenderRecording} = {}) {
  let rows;
  let revisionRows;
  let selected;
  let activeState;
  let fetchIndex;
  let fetchRevision;
  let inspection;
  let studio;
  let lastSelectedId;
  let requestedInspection;
  let active = false;
  let browsing = false;
  const name = element('h1', {id: 'assets-heading', tabindex: -1}, 'Assets');
  const result = element('div', {role: 'status'});
  const cards = element('div', {class: 'wb-asset-grid'});
  const revisionNotice = element('div', {role: 'status'});
  const loadRevisionFilters = button('Load revision filters', () => revisionDetails(revisionNotice), {disabled: true});
  const search = element('input', {type: 'search', autocomplete: 'off', placeholder: 'Search by asset name'});
  const filters = new Map(FILTERS.map(([key, label]) => [key, selectField(label, [['', 'All']], '', renderList)]));
  const browse = element('div', {class: 'wb-assets-browse'},
    element('div', {class: 'wb-assets-filters'}, element('label', {class: 'wb-field wb-assets-search'}, element('span', {}, 'Search assets'), search),
      ...[...filters.values()].map(filter => filter.element)),
    loadRevisions ? element('div', {class: 'wb-tool-group'}, loadRevisionFilters) : '', revisionNotice, result, cards);
  const back = button('Back to assets', () => returnToBrowse(true), {hidden: true});
  const detail = element('div', {class: 'wb-asset-detail', hidden: true});
  const page = element('section', {class: 'wb-route-page wb-assets-page', 'aria-labelledby': name.id},
    element('header', {}, back, name), browse, detail);
  let returnFocus;
  let returnFocusId;
  search.addEventListener('input', renderList);

  function mergedRows() {
    if (!revisionRows) return rows;
    const revisions = new Map(revisionRows.filter(row => row.current).map(row => [row.id, row]));
    return rows.map(row => revisions.get(row.id) ?? row);
  }

  function renderList() {
    if (!rows) return;
    const visible = mergedRows();
    const wanted = search.value.trim().toLowerCase();
    const controls = [...filters].map(([key, {select}]) => [key, select.value]);
    const matching = visible.filter(row => [row.title, row.class, row.id].some(value =>
      typeof value === 'string' && value.toLowerCase().includes(wanted)) && controls.every(([key, value]) => !value ||
      (key === 'tag' ? row.tags.includes(value) : key === 'status' ? row.lifecycle === value : row.compatibility === value)));
    result.replaceChildren(...(!matching.length ? [status('unavailable', visible.length ? 'No matching assets' : 'No assets published')] : []));
    cards.replaceChildren(...matching.map(row => {
      const open = button('Inspect', () => { returnFocus = open; returnFocusId = row.id; inspect(row, {focus: true}); },
        {variant: 'primary', 'aria-label': `Inspect ${row.title}`});
      if (returnFocusId === row.id) returnFocus = open;
      const image = row.thumbnail ? element('img', {src: row.thumbnail, alt: '', loading: 'lazy', width: 384, height: 220}) : '';
      return element('article', {class: 'wb-card wb-asset-card'}, image, element('h2', {}, row.title),
        element('p', {class: 'wb-muted'}, description(row)),
        row.lifecycle !== 'Published' ? status(row.lifecycle.includes('broken') ? 'failure' : 'neutral', row.lifecycle) : '', open);
    }));
  }

  function updateFilters() {
    const current = mergedRows();
    for (const [key, {select}] of filters) {
      const previous = select.value;
      const candidates = current.flatMap(row => key === 'tag' ? row.tags : [key === 'status' ? row.lifecycle : row.compatibility]);
      const values = [...new Set(candidates.filter(Boolean))].sort();
      select.replaceChildren(element('option', {value: ''}, 'All'), ...values.map(value => element('option', {value}, value)));
      if (values.includes(previous)) select.value = previous;
      select.disabled = values.length === 0;
    }
  }

  async function loadIndex() {
    if (rows || fetchIndex) return;
    fetchIndex = new AbortController();
    const {signal} = fetchIndex;
    result.replaceChildren(status('loading', 'Loading asset catalog'));
    try {
      const source = await loadCatalog({signal});
      if (signal.aborted) return;
      rows = catalogRows(source, assetBase, projectBase);
      loadRevisionFilters.disabled = false;
      updateFilters();
      renderList();
      openRequested();
    } catch {
      if (!signal.aborted) result.replaceChildren(status('failure', 'Catalog unavailable'), button('Retry catalog', loadIndex));
    } finally {
      if (!signal.aborted) fetchIndex = null;
    }
  }

  function showRevisions(row, target) {
    const revisions = revisionRows.filter(item => item.id === row.id);
    const uses = [...new Set(row.uses.map(useText).filter(Boolean))];
    target.replaceChildren(element('h2', {}, 'Revision history'),
      ...revisions.map(item => button(`Inspect revision ${item.revision}`, () => inspect(item, {focus: true}))),
      element('p', {class: 'wb-muted'}, uses.length ? `Where used · ${uses.join(', ')}` : 'Where-used records unavailable.'),
      ...row.dependencies.filter(item => isStableId(item?.id)).map(item =>
        element('p', {class: 'wb-muted'}, `${item.id} · revision ${item.revision ?? 'unavailable'}`)),
      row.demonstration ? element('p',{class:'wb-muted'},'Recorded workflow dependencies and active scene placement have separate scopes.') : '');
  }

  async function revisions(row, target) {
    await revisionDetails(target, row);
  }

  async function revisionDetails(target, row) {
    const show = () => {
      if (row) showRevisions(revisionRows.find(item => item.id === row.id && item.revision === row.revision) ?? row, target);
      else target.replaceChildren(status('neutral', 'Revision filters available'));
    };
    if (!loadRevisions) return;
    if (revisionRows) {updateFilters();renderList();show();return;}
    if (fetchRevision) fetchRevision.abort();
    fetchRevision = new AbortController();
    const {signal} = fetchRevision;
    target.replaceChildren(status('loading', 'Loading revisions'));
    try {
      const source = await loadRevisions({signal});
      if (signal.aborted) return;
      revisionRows = catalogRows(source, assetBase, projectBase);
      updateFilters();
      renderList();
      show();
    } catch {
      if (!signal.aborted) target.replaceChildren(status('failure', 'Revision records unavailable'),
        button('Retry revisions', () => revisionDetails(target, row)));
    }
  }

  function focusNativeProof() {
    const link = [...detail.querySelectorAll('a')].find(node => node.textContent === 'Blender validation evidence');
    if (link) link.focus();
    else {
      const note = element('p',{class:'wb-muted',tabindex:-1},'Current Blender validation evidence is unavailable.');
      detail.querySelector('.wb-native-proof-status')?.remove();
      note.classList.add('wb-native-proof-status');
      detail.prepend(note);
      note.focus();
    }
  }

  async function inspect(row,{focus = false,section = null,selectScene = true,focusNative = false} = {}) {
    inspection?.abort();
    fetchRevision?.abort();
    studio?.dispose();
    studio = null;
    browsing = false;
    selected = row;
    lastSelectedId = row.id;
    inspection = new AbortController();
    const {signal} = inspection;
    browse.hidden = true;
    back.hidden = detail.hidden = false;
    name.textContent = row.title;
    detail.replaceChildren(status('loading', 'Loading asset details'));
    if (focus) name.focus();
    if (selectScene) selectItem({id:row.id,origin:'public'});
    try {
      if (!row.descriptorUrl || !/^[a-f0-9]{64}$/.test(row.descriptorDigest ?? '')) throw new Error('Missing asset identity');
      const supplemental = loadRevisions && !revisionRows ? loadRevisions({signal}).then(value =>
        catalogRows(value,assetBase,projectBase)).catch(() => null) : Promise.resolve(revisionRows);
      const native = row.current && row.id === 'ent_generator_portable_a' && loadBlenderEvidence
        ? loadBlenderEvidence({signal}).catch(() => null) : null;
      const [bytes,revisionSource,blenderEvidenceUrl] = await Promise.all([fetchAsset(row.descriptorUrl,{signal,
        expectedDigest:row.descriptorDigest,maxBytes:128*1024}),supplemental,native]);
      if (signal.aborted) return;
      const blenderRecordingUrl = blenderEvidenceUrl && loadBlenderRecording
        ? await loadBlenderRecording({signal}).catch(() => null) : null;
      if (signal.aborted) return;
      if (revisionSource && !revisionRows) {
        revisionRows = revisionSource;
        updateFilters();
        renderList();
      }
      const enriched = revisionRows?.find(item => item.id === row.id && item.revision === row.revision &&
        item.descriptorDigest === row.descriptorDigest);
      if (enriched) row = enriched;
      const descriptor = parseAssetJson(bytes);
      if (descriptor.id !== row.id) throw new Error('Descriptor belongs to another asset');
      if (descriptor.schema === 2) {
        const nativeProof = descriptor.lod0_source ? {} : {blenderEvidenceUrl,blenderRecordingUrl};
        studio = createAssetStudio({descriptor,descriptorUrl:row.descriptorUrl,projectBase,row:{...row,...nativeProof}});
        studio.updateRecordingContext(activeState);
        detail.replaceChildren(studio.element);
        studio.start();
        if (section) studio.show(section);
        if (focusNative) focusNativeProof();
      } else if (descriptor.schema === 1) {
        detail.replaceChildren(element('article', {class: 'wb-card'}, element('h2', {}, 'Legacy asset'),
          element('p', {class: 'wb-muted'}, 'Preview and portable descriptor.'),
          row.thumbnail ? element('img', {src: row.thumbnail, alt: `${row.title} preview`, width: 320}) : '',
          element('a', {href: row.descriptorUrl, download: 'entity.json'}, 'Download asset descriptor')));
      } else throw new Error('Unsupported descriptor schema');
      if (loadRevisions) {
        const history = element('section', {class: 'wb-card wb-revision-history'});
        history.append(button('Show revision history', () => revisions(row, history)));
        detail.append(history);
      }
    } catch {
      if (!signal.aborted) detail.replaceChildren(status('failure', 'Asset details unavailable'),
        button('Retry asset download', () => inspect(row,{focus:true,section,selectScene,focusNative})));
    }
  }

  function returnToBrowse(focus = false) {
    inspection?.abort();
    fetchRevision?.abort();
    studio?.dispose();
    studio = selected = null;
    detail.replaceChildren();
    back.hidden = detail.hidden = true;
    browse.hidden = false;
    name.textContent = 'Assets';
    if (focus) (returnFocus?.isConnected ? returnFocus : search).focus();
  }

  function openRequested() {
    if (!active || !rows) return;
    const request = requestedInspection;
    if (browsing && !request) return;
    if (!request && (selected || !lastSelectedId)) return;
    const row = mergedRows().find(item => item.id === (request?.id ?? lastSelectedId));
    requestedInspection = null;
    if (row) {
      if (request && selected?.id === row.id && studio) {
        studio.show(request.section);
        if (request.focusNative) focusNativeProof();
      } else void inspect(row,{focus:!!request,section:request?.section,selectScene:false,focusNative:request?.focusNative});
    } else {
      if (selected) returnToBrowse();
      result.replaceChildren(status('unavailable','Selected asset is unavailable in this catalog'));
    }
  }

  function closePage() {
    active = false;
    browsing = false;
    returnToBrowse();
    fetchIndex?.abort();
    fetchIndex = null;
  }

  return {element:page,browse() {
    browsing = true;
    requestedInspection = null;
    lastSelectedId = null;
    returnToBrowse(true);
  },destroy:closePage,pauseGraphics:() => studio?.pauseGraphics(),open(id,section,{focusNative=false}={}) {
    if (!isStableId(id)) return;
    requestedInspection = {id,section,focusNative};
    openRequested();
  }, update(state) {
    activeState = state;
    if (state.taskRoute !== 'assets') {
      if (!active) return;
      closePage();
      return;
    }
    const requestedId = state.selectedItem?.origin === 'public' ? state.selectedItem.details?.assetId ?? state.selectedItem.id : null;
    if (active) {
      studio?.updateRecordingContext(state);
      if (!browsing && requestedId && !selected && requestedId !== lastSelectedId) {
        lastSelectedId = requestedId;
        openRequested();
      }
      return;
    }
    active = true;
    lastSelectedId = requestedId;
    if (rows) openRequested();
    else loadIndex();
  }};
}
