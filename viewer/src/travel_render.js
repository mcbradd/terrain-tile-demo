export const TRAVEL_COLORS = Object.freeze({road:'#F2CF9B',trail:'#99CC9B',rail:'#DEB8E4'});
const KINDS = Object.keys(TRAVEL_COLORS);
const DASH_METRES = {trail:[52,38],rail:[36,20]};

function validPoint(point,extent) {
  return Array.isArray(point) && point.length === 2 &&
    point.every(value => Number.isFinite(value) && value >= 0 && value <= extent);
}

export function decodeTravel(bytes,extent,expectedCounts) {
  const data = JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
  if (data?.schemaVersion !== 1 || !Array.isArray(data.features)) throw new Error('Travel data is unavailable.');
  const counts = {road:0,trail:0,rail:0};
  const ids = new Set();
  for (const feature of data.features) {
    const {kind,sourceId,name,parts,labelAnchor} = feature ?? {};
    const id = JSON.stringify([kind,sourceId]);
    if (!KINDS.includes(kind) || typeof sourceId !== 'string' || !sourceId || ids.has(id) ||
        !(name === null ? labelAnchor === null : typeof name === 'string' && name.length &&
          (labelAnchor === null || validPoint(labelAnchor,extent))) ||
        !Array.isArray(parts) || !parts.length || parts.some(part => !Array.isArray(part) || part.length < 2 ||
          part.some(point => !validPoint(point,extent)))) throw new Error('Travel routes do not match this terrain.');
    ids.add(id);
    counts[kind]++;
  }
  if (!expectedCounts || KINDS.some(kind => counts[kind] !== expectedCounts[kind])) {
    throw new Error('Travel route counts do not match this terrain.');
  }
  return data.features;
}

// Road coverage is independent. The second channel is signed about 128, with trails above
// neutral and rails below it. Linear texture filtering preserves soft edges in both directions.
export function rasterizeTravel(features,size,extent) {
  const mask = new Uint8Array(size * size * 2);
  for (let index = 1; index < mask.length; index += 2) mask[index] = 128;
  const scale = size / extent;
  const cell = value => Math.min(size - 1,Math.floor(value * scale));

  for (const kind of KINDS) {
    const dash = DASH_METRES[kind];
    for (const feature of features) {
      if (feature.kind !== kind) continue;
      for (const line of feature.parts) {
        let distance = 0;
        for (let i = 1; i < line.length; i++) {
          const [x,z] = line[i - 1];
          const dx = line[i][0] - x, dz = line[i][1] - z;
          const length = Math.hypot(dx,dz);
          const steps = Math.max(1,Math.ceil(length * scale * 2));
          for (let s = 0; s <= steps; s++) {
            const part = s / steps;
            if (dash && (distance + length * part) % (dash[0] + dash[1]) >= dash[0]) continue;
            const index = 2 * (cell(z + dz * part) * size + cell(x + dx * part));
            if (kind === 'road') mask[index] = 255;
            else mask[index + 1] = kind === 'trail' ? 255 : 0;
          }
          distance += length;
        }
      }
    }
  }
  return mask;
}

export function combineCoverage(size,streams,travel) {
  const bytes = new Uint8Array(size * size * 4);
  const channels = streams ? streams.length / (size * size) : 0;
  for (let pixel = 0; pixel < size * size; pixel++) {
    bytes[pixel * 4] = streams?.[pixel * channels] ?? 0;
    bytes[pixel * 4 + 1] = streams?.[pixel * channels + 1] ?? 0;
    bytes[pixel * 4 + 2] = travel[pixel * 2];
    bytes[pixel * 4 + 3] = travel[pixel * 2 + 1];
  }
  return bytes;
}
