import {analyzeTerrainSegment} from '../../terrain_analysis.js';
import {button, element, status} from '../components/controls.js';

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

export function createSceneDiagnostics(onRetryChunk) {
  let aoi;
  let analysis;
  const sources = element('dl', {class: 'wb-facts'});
  const coverage = element('dl', {class: 'wb-facts'});
  const missing = element('div', {class: 'wb-tool-content'});
  const provenance = element('details', {class: 'wb-disclosure wb-detail-tool'}, element('summary', {}, 'Source and provenance'), sources);
  const streaming = element('details', {class: 'wb-disclosure wb-detail-tool'}, element('summary', {}, 'Streaming coverage'), coverage, missing);
  const start = endpoint('Start');
  const end = endpoint('End');
  const summarize = element('div', {role: 'status'});
  const sampleList = element('div', {class: 'wb-tool-content'});
  const run = element('button', {type: 'submit', class: 'wb-button wb-button--primary'}, 'Analyze terrain');
  const assumption = element('p', {class: 'wb-muted'});
  const form = element('form', {class: 'wb-tool-content'}, assumption, start.element, end.element, run, summarize, sampleList);
  const crossSection = element('details', {class: 'wb-disclosure wb-detail-tool'}, element('summary', {}, 'Terrain cross-section'), form);
  const point = endpoint => Object.fromEntries(Object.entries(endpoint.fields).map(([key, field]) => [key, field.valueAsNumber]));
  const reasonLabels = {nodata: 'The line crosses a NoData area.', outside_source: 'An endpoint is outside source coverage.',
    clearance_interval_crosses_zero: 'The clearance interval crosses zero.'};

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
        element('p', {class: 'wb-muted'}, `Approximation ${result.assumptions.approximationM} m · clearance ${result.assumptions.clearanceM} m.`));
      showSamples(result.samples);
    } catch {
      summarize.replaceChildren(status('failure', 'Analysis unavailable', 'Check the endpoints and canonical source grid.'));
    }
  });

  return {element: element('div', {class: 'wb-tool-sections'}, provenance, streaming, crossSection), update(nextAoi, data) {
    if (aoi !== nextAoi || analysis !== data.analysis) {
      if (aoi !== nextAoi) form.reset();
      summarize.replaceChildren();
      sampleList.replaceChildren();
    }
    aoi = nextAoi;
    analysis = data.analysis;
    run.disabled = start.element.disabled = end.element.disabled = !analysis?.grid;
    assumption.textContent = analysis?.grid ? `Tile-local ${analysis.crs ?? 'coordinate system'} · metres · terrain only.` :
      'Canonical terrain grid unavailable.';
    const source = data.provenance ?? {};
    records(sources, [['Source date', source.sourceDate], ['Horizontal CRS', source.horizontalCrs], ['Horizontal units', source.horizontalUnits],
      ['Vertical datum', source.verticalDatum], ['Vertical units', source.verticalUnits], ['Cell spacing', source.cellSpacing],
      ['NoData policy', source.noDataPolicy], ['Transform history', source.transformHistory], ['Source uncertainty', source.sourceUncertainty],
      ['Coordinate check', source.coordinateCheck], ['Mesh approximation', source.meshApproximation]]);
    const stream = data.streaming ?? {};
    records(coverage, [['Coverage', stream.coverage], ['Source boundary', stream.boundary],
      ['Received bytes', stream.receivedBytes], ['Resident content', stream.residentBytes], ['Selection error', stream.selectionError]]);
    missing.replaceChildren(...(stream.unavailable ?? []).map(region => element('div', {class: 'wb-tool-group'},
      status('unavailable', region.label || region.id, region.reason),
      region.retryable ? button(`Retry ${region.label || region.id}`, () => onRetryChunk(region.id)) : '')));
  }};
}
