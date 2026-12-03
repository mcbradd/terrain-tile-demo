import {createHash} from 'node:crypto';
import {denseArray, digest} from '../capture/performance/validation.mjs';

export function checkPerformanceSurface(raw, plan) {
  const selected = plan?.selectedSurface;
  const observed = raw?.trace?.environment?.surface;
  const fetched = raw?.contentBinding?.browser?.files;
  if (!selected || !denseArray(selected.chunks) || selected.chunks.length !== 16 ||
      !denseArray(selected.textures) || selected.textures.length !== 2 || !selected.textures.every(digest) ||
      !selected.requiredFiles || !observed || !fetched ||
      !Number.isSafeInteger(observed.generation) || observed.generation < 1)
    return ['missing_independent_active_surface'];

  const chunks = selected.chunks.map(({id,k,sha256,edge_sha256}) => ({id,k,sha256,edge_sha256}));
  const wanted = {aoi:plan.aoi,profile:plan.profile,generation:observed.generation,coverage:'settled',
    chunks,textures:selected.textures};
  const actual = {aoi:observed.aoi,profile:observed.profile,generation:observed.generation,coverage:observed.coverage,
    chunks:observed.chunks,textures:observed.textures};
  const wantedId = createHash('sha256').update(JSON.stringify(wanted)).digest('hex');
  if (JSON.stringify(actual) !== JSON.stringify(wanted) || observed.active_surface_id !== wantedId ||
      plan.activeSurfaceId !== wantedId || raw.activeSurfaceId !== wantedId ||
      raw.samples.some(sample => sample?.context?.generation !== wanted.generation))
    return ['reference_active_surface_differs_from_frozen_selection'];

  if (Object.entries(selected.requiredFiles).some(([path,hash]) => !digest(hash) || fetched[path] !== hash))
    return ['selected_surface_bytes_not_observed_by_browser'];
  return [];
}
