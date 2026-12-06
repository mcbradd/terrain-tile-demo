// Arc-length motion keeps speed independent of the source vertex spacing.
export function fieldRoute({points, speed_mps, clearance_m, phase, back_out = false}) {
  const legs = [];
  let length = 0;
  for (let i = 1; i < points.length; ++i) {
    const [x, z] = points[i - 1];
    const dx = points[i][0] - x, dz = points[i][1] - z;
    const distance = Math.hypot(dx, dz);
    if (!distance) continue;
    legs.push({x, z, dx, dz, start:length, end:length + distance,
      heading:Math.atan2(dx, -dz) * 180 / Math.PI});
    length += distance;
  }
  return {legs, length, speed:speed_mps, clearance:clearance_m, phase, backOut:back_out};
}

export function sampleFieldRoute(route, seconds) {
  const {legs, length, speed, phase} = route;
  const travel = (seconds * speed + phase * 2 * length) % (2 * length);
  const reverse = travel >= length;
  const distance = reverse ? 2 * length - travel : travel;
  let low = 0, high = legs.length - 1;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (distance < legs[mid].end) high = mid;
    else low = mid + 1;
  }
  const {x, z, dx, dz, start, end, heading} = legs[low];
  const t = (distance - start) / (end - start);
  return {x:x + dx * t, z:z + dz * t, heading_deg:(heading + (reverse && !route.backOut ? 540 : 360)) % 360};
}
