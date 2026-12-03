// C08 resource estimates, deliberately separate from encoded transfer size.
const BYTES_PER_TEXEL = Object.freeze({r8: 1, rg8: 2, rgba8: 4, r16: 2, rg16: 4,
  rgba16f: 8, r32f: 4, rg32f: 8, rgba32f: 16, depth16: 2, depth24stencil8: 4});
const natural = n => Number.isSafeInteger(n) && n >= 0;
export function textureResidency({width, height, format, levels = 1, layers = 1, samples = 1}) {
  const stride = BYTES_PER_TEXEL[format];
  if (!stride || ![width, height, levels, layers, samples].every(n => natural(n) && n > 0) ||
      levels > 1 + Math.floor(Math.log2(Math.max(width, height)))) throw new Error('Unsupported texture allocation');
  let bytes = 0;
  for (let level = 0; level < levels; level++)
    bytes += Math.max(1, Math.floor(width / 2 ** level)) * Math.max(1, Math.floor(height / 2 ** level)) * stride * layers * samples;
  if (!Number.isSafeInteger(bytes)) throw new Error('Texture allocation exceeds numeric range');
  return bytes;
}

export function evaluateResources({passes, textures, terrainSamples, encodedProfileBytes}, budget) {
  const limits = ['frame_tris_max', 'terrain_tris_max', 'entity_tris_max', 'draw_calls_max',
    'texture_bytes_max', 'max_texture_dim', 'terrain_tex_samples_max', 'web_payload_bytes_max'];
  if (!budget || !limits.every(k => natural(budget[k]))) throw new Error('Complete profile budget required');
  if (!Array.isArray(passes) || !Array.isArray(textures) || !natural(terrainSamples) || !natural(encodedProfileBytes))
    throw new Error('Incomplete resource observation');
  const totals = {frameTriangles: 0, terrainTriangles: 0, entityTriangles: 0, draws: 0, textureBytes: 0};
  const ids = new Set(); const errors = [];
  for (const pass of passes) {
    if (!['terrain', 'entities', 'overhead'].includes(pass.scope) || !natural(pass.triangles) || !natural(pass.draws))
      throw new Error('Invalid renderer pass');
    totals.frameTriangles += pass.triangles; totals.draws += pass.draws;
    if (pass.scope === 'terrain') totals.terrainTriangles += pass.triangles;
    if (pass.scope === 'entities') totals.entityTriangles += pass.triangles;
  }
  for (const texture of textures) {
    if (!texture.id || ids.has(texture.id)) throw new Error('Allocation IDs must be unique');
    ids.add(texture.id); totals.textureBytes += textureResidency(texture);
    if (Math.max(texture.width, texture.height) > budget.max_texture_dim) errors.push(`dimension:${texture.id}`);
  }
  for (const [key, limit] of [['frameTriangles','frame_tris_max'], ['terrainTriangles','terrain_tris_max'],
    ['entityTriangles','entity_tris_max'], ['draws','draw_calls_max'], ['textureBytes','texture_bytes_max']])
    if (totals[key] > budget[limit]) errors.push(key);
  if (terrainSamples > budget.terrain_tex_samples_max) errors.push('terrainSamples');
  if (encodedProfileBytes > budget.web_payload_bytes_max) errors.push('encodedProfileBytes');
  return {status: errors.length ? 'fail' : 'pass', errors, totals,
    residencyKind: 'format_dimensions_mips_estimate', encodedProfileBytes};
}

export function evaluateDisposal(baseline, cycles, cacheAllowance = {}) {
  const keys = ['geometries', 'textures', 'renderTargets'];
  if (!keys.every(k => natural(baseline[k]) && natural(cacheAllowance[k] ?? 0))) throw new Error('Invalid warmed baseline/cache cap');
  const errors = [];
  if (cycles.length < 20) errors.push('insufficient_cycles');
  cycles.forEach((cycle, index) => {
    if (cycle.disposed !== true) errors.push(`not_disposed:${index}`);
    for (const key of keys) if (!natural(cycle[key]) || cycle[key] > baseline[key] + (cacheAllowance[key] ?? 0))
      errors.push(`${key}:${index}`);
  });
  for (const key of keys) if (cycles.length >= 20 && cycles.at(-1)[key] > cycles[0][key] &&
    cycles.every((c, i) => i === 0 || c[key] >= cycles[i - 1][key])) errors.push(`monotonic_growth:${key}`);
  return {status: errors.length ? 'fail' : 'pass', errors, cycles: cycles.length};
}
