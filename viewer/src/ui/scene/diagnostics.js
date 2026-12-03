import {analyzeTerrainSegment, sampleTerrainGrid} from '../../terrain_analysis.js';
import {button, element, hashDisclosure, status} from '../components/controls.js';
import {assetUrl} from '../assets/files.js';

function endpoint(name) {
  const fields = Object.fromEntries([['x', 'East X'], ['y', 'Elevation Y'], ['z', 'South Z']].map(([axis, label]) =>
    [axis, element('input', {type: 'number', step: 'any', required: true, 'aria-label': `${name} ${label} (m)`})]));
  return {fields, element: element('fieldset', {class: 'wb-endpoint'}, element('legend', {}, name),
    ...Object.entries(fields).map(([axis, input]) => element('label', {class: 'wb-field'}, axis.toUpperCase(), input)))};
}

function records(target, pairs) {
  target.replaceChildren(...pairs.flatMap(([key, value]) => [element('dt', {}, key),
    element('dd', {}, (typeof value === 'number' && Number.isFinite(value)) || (typeof value === 'string' && value)
      ? String(value) : 'Unavailable')]));
}

export function createSceneDiagnostics(onRetryChunk,{loadAnalysis} = {}) {
  let aoi;
  let analysis;
  let reference;
  let referenceKey;
  let pending;
  let station;
  const sources = element('dl', {class: 'wb-facts'});
  const sourceLink = element('p',{class:'wb-muted'});
  const coverage = element('dl', {class: 'wb-facts'});
  const missing = element('div', {class: 'wb-tool-content'});
  const provenance = element('details',{class:'wb-disclosure wb-detail-tool','data-wb-provenance':true},
    element('summary', {}, 'Source and provenance'), sources,sourceLink);
  const streaming = element('details', {class: 'wb-disclosure wb-detail-tool'}, element('summary', {}, 'Streaming coverage'), coverage, missing);
  const start = endpoint('Start');
  const end = endpoint('End');
  const summarize = element('div', {role: 'status'});
  const sampleList = element('div', {class: 'wb-tool-content'});
  const run = element('button', {type: 'submit', class: 'wb-button wb-button--primary'}, 'Analyze terrain');
  const assumption = element('p', {class: 'wb-muted'});
  const exclusions = element('p',{class:'wb-muted'},
    'Model exclusions include vegetation, structures, refraction and sensor characteristics.');
  const sourceStatus = element('div',{role:'status'});
  const digest = element('div',{class:'wb-muted'});
  const fromStart = button('Use selected feature as start', () => placeStation(start));
  const fromEnd = button('Use selected feature as end', () => placeStation(end));
  start.element.append(fromStart);
  end.element.append(fromEnd);
  const form = element('form',{class:'wb-tool-content'},assumption,exclusions,sourceStatus,digest,
    start.element,end.element,run,summarize,sampleList);
  const crossSection = element('details', {class: 'wb-disclosure wb-detail-tool'}, element('summary', {}, 'Terrain cross-section'), form);
  const point = endpoint => Object.fromEntries(Object.entries(endpoint.fields).map(([key, field]) => [key, field.valueAsNumber]));
  const reasonLabels = {nodata: 'The line crosses a NoData area.', outside_source: 'An endpoint is outside source coverage.',
    clearance_interval_crosses_zero: 'The clearance interval crosses zero.'};

  function enableAnalysis() {
    const available = !!analysis?.grid;
    run.disabled = start.element.disabled = end.element.disabled = !available;
    fromStart.disabled = fromEnd.disabled = !(available && station);
    assumption.textContent = analysis?.grid ? `Tile-local ${analysis.crs ?? 'coordinate system'} · metres · terrain only.` :
      reference ? 'Analysis uses the published elevation grid for this place.' : 'Canonical terrain grid unavailable.';
    digest.replaceChildren(analysis?.descriptor ? hashDisclosure(analysis.grid.sha256) : '');
  }

  async function fetchGrid() {
    if (!reference || !loadAnalysis || pending || analysis?.grid) return;
    const controller = new AbortController();
    pending = controller;
    const {signal} = controller;
    sourceStatus.replaceChildren(status('loading','Loading canonical terrain grid'));
    try {
      const result = await loadAnalysis(reference,{signal});
      if (signal.aborted) return;
      analysis = result;
      sourceStatus.replaceChildren();
      enableAnalysis();
    } catch {
      if (!signal.aborted) sourceStatus.replaceChildren(status('failure','Source grid unavailable'),
        button('Retry source grid',() => void fetchGrid()));
    } finally {
      if (pending === controller) pending = null;
    }
  }

  function placeStation(endpoint) {
    if (!station || !analysis?.grid) return;
    const {x,z,label} = station;
    const y = sampleTerrainGrid(analysis.grid,x,z);
    if (y === null) {
      summarize.replaceChildren(status('unavailable','Source elevation unavailable at selected feature'));
      return;
    }
    for (const [axis,value] of Object.entries({x,y,z})) endpoint.fields[axis].value = String(value);
    summarize.replaceChildren(status('neutral','Endpoint set from selected feature',label));
    sampleList.replaceChildren();
    endpoint.fields.y.focus();
  }

  crossSection.addEventListener('toggle',() => {
    if (crossSection.open) void fetchGrid();
    else {pending?.abort();pending=null;sourceStatus.replaceChildren();}
  });

  function showSamples(samples) {
    if (!samples.length) return;
    const list = element('ol', {class: 'wb-samples'});
    const pageLabel = element('p', {class: 'wb-muted'});
    let offset = 0;
    const pageSize = 12;
    const previous = button('Previous samples', () => { offset -= pageSize; update(); });
    const next = button('Next samples', () => { offset += pageSize; update(); });
    function update() {
      const end = Math.min(samples.length, offset + pageSize);
      list.start = offset + 1;
      list.replaceChildren(...samples.slice(offset, end).map(sample => element('li', {},
        `${sample.distanceM.toFixed(2)} m along path · ${sample.terrainY === null ? 'NoData' : `${sample.terrainY.toFixed(2)} m source elevation`}`)));
      pageLabel.textContent = `Samples ${offset + 1}–${end} of ${samples.length}`;
      previous.disabled = offset === 0;
      next.disabled = end === samples.length;
    }
    update();
    sampleList.append(pageLabel, list, element('div', {class: 'wb-tool-group'}, previous, next));
  }

  form.addEventListener('submit', event => {
    event.preventDefault();
    if (!analysis?.grid) return;
    sampleList.replaceChildren();
    try {
      const result = analyzeTerrainSegment(analysis.grid, point(start), point(end), analysis.assumptions);
      const tone = result.status === 'indeterminate' ? 'warning' : 'neutral';
      summarize.replaceChildren(status(tone, `Terrain-only result · ${result.status}`, reasonLabels[result.reason]),
        element('p', {class: 'wb-muted'}, result.assumptions.confidence === 'unknown'
          ? 'Source vertical uncertainty unknown.' : `Source uncertainty: ${result.assumptions.uncertaintyM} m.`),
        element('p', {class: 'wb-muted'}, `Source-grid triangles · diagonal ${result.assumptions.diagonal.toUpperCase()} · approximation ${result.assumptions.approximationM} m.`));
      if (analysis.assumptions?.uncertaintyBasis) summarize.append(element('p',{class:'wb-muted'},analysis.assumptions.uncertaintyBasis));
      if (result.clearanceIntervalM) summarize.append(element('p',{class:'wb-muted'},
        `Geometric clearance interval ${result.clearanceIntervalM.map(value => value.toFixed(2)).join(' to ')} m.`));
      showSamples(result.samples);
    } catch {
      summarize.replaceChildren(status('failure', 'Analysis unavailable', 'Check the endpoints and canonical source grid.'));
    }
  });

  return {element:element('div',{class:'wb-tool-sections'},provenance,streaming,crossSection),
    setStation(next) {
      station = next;
      fromStart.disabled = fromEnd.disabled = !analysis?.grid || !station;
    },
    dispose() {pending?.abort();},
    update(nextAoi,data) {
      const nextReference = data.analysisReference;
      const nextKey = nextReference?.sha256 ?? data.analysis?.grid?.sha256;
      if (aoi !== nextAoi || referenceKey !== nextKey) {
        pending?.abort();
        pending = null;
        sourceStatus.replaceChildren();
        if (aoi !== nextAoi) form.reset();
        summarize.replaceChildren();
        sampleList.replaceChildren();
        analysis = data.analysis;
        reference = nextReference;
        referenceKey = nextKey;
      } else if (data.analysis) analysis = data.analysis;
      aoi = nextAoi;
      enableAnalysis();
      if (crossSection.open) void fetchGrid();
      const source = data.provenance ?? {};
      records(sources,[['Source date',source.sourceDate],['Retrieved',source.retrieved],['Elevation product',source.product],
        ['Horizontal CRS',source.horizontalCrs],['Horizontal units',source.horizontalUnits],
        ['Vertical datum',source.verticalDatum],['Vertical units',source.verticalUnits],['Cell spacing',source.cellSpacing],
        ['NoData policy',source.noDataPolicy],['Transform history',source.transformHistory],['Source uncertainty',source.sourceUncertainty],
        ['Coordinate check',source.coordinateCheck],['Mesh approximation',source.meshApproximation]]);
      sourceLink.replaceChildren();
      if (source.sourceGrid) {
        const url = assetUrl(new URL('.',document.baseURI),source.sourceGrid);
        sourceLink.append(element('a',{href:url.href},'Source grid descriptor'));
      }
      const stream = data.streaming ?? {};
      records(coverage,[['Coverage',stream.coverage],['Source boundary',stream.boundary],['Received bytes',stream.receivedBytes],
        ['Encoded terrain selection',stream.encodedSelectionBytes],
        ['Resident content',stream.residentBytes],['Selection error',stream.selectionError]]);
      missing.replaceChildren(...(stream.unavailable ?? []).map(region => element('div',{class:'wb-tool-group'},
        status('unavailable',region.label || region.id,region.reason),
        region.retryable ? button(`Retry ${region.label || region.id}`, () => onRetryChunk(region.id)) : '')));
    },
  };
}
