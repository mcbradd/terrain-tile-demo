// C08 v1 workload contract. Device observations are collected separately.
import {evaluateTimingTrace} from './timing.mjs';
import {evaluateResources} from './resources.mjs';
import {denseArray, digest, identifier} from './validation.mjs';

export const AOIS = Object.freeze(['anza_borrego_01', 'st_helens_01']);
export const PROFILES = Object.freeze(['workstation', 'mobile_ar', 'integrated_laptop']);
export const WORKLOADS = Object.freeze([
  {id: 'B0', baseMap: 'terrain', display: 'opaque', overlays: [], heroCount: 0},
  {id: 'B1', baseMap: 'terrain', display: 'opaque', overlays: ['contours', 'grid', 'entities'], heroCount: 1},
  {id: 'B2', baseMap: 'terrain', display: 'opaque', overlays: ['contours', 'grid', 'entities', 'scatter', 'streams', 'state'], heroCount: 1},
  {id: 'B3', baseMap: 'surface', display: 'opaque', overlays: ['contours', 'grid', 'entities', 'scatter', 'streams', 'state'], heroCount: 1},
  {id: 'B4', baseMap: 'terrain', display: 'additive-preview', overlays: ['contours', 'grid', 'entities', 'scatter', 'streams', 'state'], heroCount: 1},
].map(w => Object.freeze({...w, overlays: Object.freeze(w.overlays)})));

export function shortWorkloadMatrix() {
  return AOIS.flatMap(aoi => PROFILES.flatMap(profile => WORKLOADS.map(workload => ({
    contractVersion: 1, caseId: `${aoi}/${profile}/${workload.id}`, aoi, profile, workload,
    width: 1920, height: 1080, dpr: 1, warmupFrames: 60, measuredFrames: 600,
  }))));
}

export function validateHeroSubmission(workloadId, expectedAsset, rendered) {
  const workload = WORKLOADS.find(w => w.id === workloadId);
  if (!workload) throw new Error('Unknown workload');
  if (!denseArray(rendered)) return false;
  if (workload.heroCount === 0) return rendered.length === 0;
  if (!digest(expectedAsset?.revisionHash) || !Number.isSafeInteger(expectedAsset.highestSupportedLod) ||
      expectedAsset.highestSupportedLod < 0 || !Number.isSafeInteger(expectedAsset.maximumCount) ||
      expectedAsset.maximumCount < 1) return false;
  // The producer's versioned cap is authoritative; default fixture cap is one.
  return rendered.length === expectedAsset.maximumCount && rendered.every(instance =>
    identifier(instance?.instanceId) && instance.visible === true && instance.submitted === true &&
    instance.materialPath === 'pbr' && instance.revisionHash === expectedAsset.revisionHash &&
    instance.lod === expectedAsset.highestSupportedLod) &&
    new Set(rendered.map(instance => instance.instanceId)).size === rendered.length;
}

const REFERENCE_FIELDS = ['device', 'browser', 'browserVersion', 'renderer'];

function expectedCases(matrix, capturePlan) {
  const {contentId, checkerHash, reference, cases} = capturePlan ?? {};
  if (!digest(contentId) || !digest(checkerHash) || !REFERENCE_FIELDS.every(key => identifier(reference?.[key])) ||
      !denseArray(cases) || cases.length !== matrix.size) return null;
  const expected = new Map();
  for (const item of cases) {
    if (!matrix.has(item?.caseId) || expected.has(item.caseId) ||
        !digest(item.workloadHash) || !digest(item.activeSurfaceId)) return null;
    expected.set(item.caseId, item);
  }
  return expected;
}

function checkCase(record, cell, capturePlan, planned) {
  if (record.aoi !== cell.aoi || record.profile !== cell.profile || record.workloadId !== cell.workload.id ||
      record.contentId !== capturePlan.contentId || record.checkerHash !== capturePlan.checkerHash ||
      record.workloadHash !== planned.workloadHash || record.activeSurfaceId !== planned.activeSurfaceId ||
      !REFERENCE_FIELDS.every(key => record.trace?.environment?.[key] === capturePlan.reference[key])) {
    return 'identity_mismatch';
  }
  const {workload} = cell;
  const effective = record.effective;
  if (!effective || effective.baseMap !== workload.baseMap || effective.display !== workload.display ||
      effective.terrainSubmitted !== true || effective.debug !== false || !denseArray(effective.overlays) ||
      effective.overlays.length !== workload.overlays.length ||
      !workload.overlays.every(layer => effective.overlays.includes(layer)) ||
      !validateHeroSubmission(workload.id, planned.heroAsset, effective.heroes)) return 'ineffective_workload';

  if (evaluateTimingTrace(record.trace).status !== 'pass') return 'timing_not_passed';
  try {
    const result = evaluateResources(record.resources, planned.budget, planned.resourceInventory);
    if (result.status !== 'pass' || (result.totals.entityTriangles > 0) !== (workload.heroCount > 0)) {
      return 'resources_not_passed';
    }
  } catch {
    return 'invalid_resources';
  }
  return null;
}

// Capture plans come from the caller's independently prepared runtime and device context.
// This checks raw observations against that plan; W02/W04 still authenticate their origin.
export function validateWorkloadCoverage(records, capturePlan) {
  const matrix = new Map(shortWorkloadMatrix().map(cell => [cell.caseId, cell]));
  const received = Array.isArray(records) ? records.length : 0;
  const expected = expectedCases(matrix, capturePlan);
  if (!expected || !denseArray(records)) {
    return {status: 'fail', expected: matrix.size, received, errors: [
      ...(!expected ? ['invalid_capture_plan'] : []), ...(!denseArray(records) ? ['incomplete_records'] : []),
    ]};
  }
  const seen = new Set();
  const errors = [];
  for (const record of records) {
    const id = record?.caseId;
    if (!matrix.has(id)) errors.push(`unknown:${id}`);
    else if (seen.has(id)) errors.push(`duplicate:${id}`);
    else {
      const error = checkCase(record, matrix.get(id), capturePlan, expected.get(id));
      if (error) errors.push(`${error}:${id}`);
    }
    seen.add(id);
  }
  for (const id of matrix.keys()) if (!seen.has(id)) errors.push(`missing:${id}`);
  return {status: errors.length ? 'fail' : 'pass', expected: matrix.size, received, errors};
}
