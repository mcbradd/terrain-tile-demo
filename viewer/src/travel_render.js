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

// Integrate a one-texel-wide edge around a round-ended stroke at each texel center.
export function strokeSegment(size, x, z, dx, dz, radius, write) {
  const reach = radius + 0.5;
  const lengthSquared = dx * dx + dz * dz;
  const xMin = Math.max(0, Math.ceil(Math.min(x, x + dx) - reach - 0.5));
  const xMax = Math.min(size - 1, Math.floor(Math.max(x, x + dx) + reach - 0.5));
  const zMin = Math.max(0, Math.ceil(Math.min(z, z + dz) - reach - 0.5));
  const zMax = Math.min(size - 1, Math.floor(Math.max(z, z + dz) + reach - 0.5));
  for (let row = zMin; row <= zMax; row++) {
    const v = row + 0.5 - z;
    const t0 = dz ? Math.min(1, Math.max(0, (v - reach) / dz)) : 0;
    const t1 = dz ? Math.min(1, Math.max(0, (v + reach) / dz)) : 1;
    const left = Math.max(xMin, Math.ceil(x + Math.min(t0 * dx, t1 * dx) - reach - 0.5));
    const right = Math.min(xMax, Math.floor(x + Math.max(t0 * dx, t1 * dx) + reach - 0.5));
    for (let col = left; col <= right; col++) {
      const u = col + 0.5 - x;
      const t = lengthSquared ? Math.min(1, Math.max(0, (u * dx + v * dz) / lengthSquared)) : 0;
      const coverage = Math.round(255 * Math.min(1, reach - Math.hypot(u - t * dx, v - t * dz)));
      if (coverage > 0) write(row * size + col, coverage, t);
    }
  }
}

// Roads have an independent channel. Trails and rails share a signed channel centered at 128.
export function rasterizeTravel(features, size, extent) {
  const mask = new Uint8Array(size * size * 2);
  for (let index = 1; index < mask.length; index += 2) mask[index] = 128;
  const scale = size / extent;

  for (const {kind, parts} of features) {
    const dash = DASH_METRES[kind];
    const write = (pixel, coverage) => {
      const index = pixel * 2;
      if (kind === 'road') {
        mask[index] = Math.max(mask[index], coverage);
        return;
      }
      const rail = kind === 'rail';
      const signed = Math.round(coverage * (rail ? -128 : 127) / 255);
      const previous = mask[index + 1] - 128;
      if (Math.abs(signed) > Math.abs(previous) || (rail && Math.abs(signed) === Math.abs(previous))) {
        mask[index + 1] = 128 + signed;
      }
    };
    for (const line of parts) {
      let distance = 0;
      for (let i = 1; i < line.length; i++) {
        const [x, z] = line[i - 1];
        const dx = line[i][0] - x;
        const dz = line[i][1] - z;
        const length = Math.hypot(dx, dz);
        if (!length) continue;
        if (!dash) {
          strokeSegment(size, x * scale, z * scale, dx * scale, dz * scale, 0.75, write);
        } else {
          const [on, off] = dash;
          const period = on + off;
          for (let start = -distance % period; start < length; start += period) {
            const end = Math.min(length, start + on);
            const begin = Math.max(0, start);
            if (end <= begin) continue;
            const a = begin / length;
            const span = (end - begin) / length;
            strokeSegment(size, (x + dx * a) * scale, (z + dz * a) * scale,
              dx * scale * span, dz * scale * span, 0.55, write);
          }
        }
        distance += length;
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
