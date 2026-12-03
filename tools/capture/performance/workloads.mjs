// C08 v1 workload contract. Device observations are collected separately.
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

export function validateWorkloadCoverage(records) {
  const expected = new Set(shortWorkloadMatrix().map(c => c.caseId));
  const seen = new Set(); const errors = [];
  for (const record of records) {
    if (!expected.has(record.caseId)) errors.push(`unknown:${record.caseId}`);
    if (seen.has(record.caseId)) errors.push(`duplicate:${record.caseId}`);
    seen.add(record.caseId);
    if (record.status !== 'pass') errors.push(`not_passed:${record.caseId}`);
  }
  for (const id of expected) if (!seen.has(id)) errors.push(`missing:${id}`);
  return {status: errors.length ? 'fail' : 'pass', expected: expected.size, received: records.length, errors};
}

export function validateHeroSubmission(workloadId, expectedAsset, rendered) {
  const workload = WORKLOADS.find(w => w.id === workloadId);
  if (!workload) throw new Error('Unknown workload');
  if (workload.heroCount === 0) return rendered.length === 0;
  if (!expectedAsset?.revisionHash || !Number.isInteger(expectedAsset.highestSupportedLod) ||
      !Number.isInteger(expectedAsset.maximumCount) || expectedAsset.maximumCount < 1) return false;
  // The producer's versioned cap is authoritative; default fixture cap is one.
  return rendered.length === expectedAsset.maximumCount && rendered.every(instance =>
    instance.visible === true && instance.submitted === true && instance.materialPath === 'pbr' &&
    instance.revisionHash === expectedAsset.revisionHash && instance.lod === expectedAsset.highestSupportedLod);
}
