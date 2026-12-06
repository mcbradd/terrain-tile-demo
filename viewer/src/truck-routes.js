const add = (p, direction, length) => [p[0] + direction[0] * length, p[1] + direction[1] * length];
const distance = (a, b) => Math.hypot(b[0] - a[0], b[1] - a[1]);
const direction = (a, b) => {
  const length = distance(a, b);
  return [(b[0] - a[0]) / length, (b[1] - a[1]) / length];
};
const opposite = ([x, z]) => [-x, -z];
const across = ([x, z]) => [z, -x];

function curve(a, b, c, d, samples = 32) {
  return Array.from({length:samples + 1}, (_, i) => {
    const t = i / samples, u = 1 - t;
    return a.map((value, axis) =>
      u ** 3 * value + 3 * u * u * t * b[axis] + 3 * u * t * t * c[axis] + t ** 3 * d[axis]);
  });
}

// Keep the tangent aligned at the centerline even though the turnaround sweeps aside.
function turnaround(point, tangent, radius) {
  const otherSide = across(tangent);
  const tip = add(add(point, tangent, radius), otherSide, 2 * radius);
  return [
    ...curve(point, add(point,tangent,2 * radius), add(tip,tangent,radius), tip),
    ...curve(tip, add(tip,tangent,-radius), add(point,tangent,1.5 * radius), point).slice(1),
  ];
}

function roadLegs(points, speed) {
  // Move map-edge termini inward before drawing the short turnout beyond them.
  const extent = 10240;
  const inset = ([x,z]) => Math.min(x,z,extent-x,extent-z) >= 8;
  const start = points.findIndex(inset);
  const end = points.findLastIndex(inset);
  const road = end > start && start !== -1 ? points.slice(start,end + 1) : points;
  return [
    {points:road, speed},
    {points:turnaround(road.at(-1),direction(road.at(-2),road.at(-1)),3.2), speed:3},
    {points:road.toReversed(), speed},
    {points:turnaround(road[0],direction(road[1],road[0]),3.2), speed:3},
  ];
}

function stationLegs({anchor,front,depth,road,radius:r}, scale, speed) {
  const side = across(front);
  const local = (u,v) => add(add(anchor,side,u * scale),front,v * scale);
  const [start,leave,join,end] = road;
  const tangent = direction(start,end);
  const inbound = local(-r,depth + 0.8);
  const outbound = local(r,depth + 0.8);
  const parked = local(-r,-depth + 3.8);
  const exit = local(r,-depth + 3.8);
  const drivewayDuration = Math.max(2, distance(anchor,leave) / 21);
  const connector = (a, startDirection, b, endDirection) => {
    const handle = distance(a,b) * 0.34;
    return curve(a,add(a,startDirection,handle),add(b,endDirection,-handle),b);
  };
  const turn = Array.from({length:33}, (_, i) => {
    const angle = Math.PI * i / 32;
    return local(-r * Math.cos(angle),-depth + 3.8 - r * Math.sin(angle));
  });
  return [
    {points:[start,leave], speed},
    {points:connector(leave,tangent,inbound,opposite(front)), duration:drivewayDuration},
    {points:[inbound,parked], speed:2.8 * scale},
    {points:[parked], duration:3},
    {points:turn, speed:2.2 * scale},
    {points:[exit,outbound], speed:2.8 * scale},
    {points:connector(outbound,front,join,tangent), duration:drivewayDuration},
    {points:[join,end], speed},
    {points:turnaround(end,tangent,3.2), speed:3},
    {points:[end,start], speed},
    {points:turnaround(start,opposite(tangent),3.2), speed:3},
  ];
}

export function truckRoute(spec, scale) {
  const portions = spec.station ? stationLegs(spec.station,scale,spec.speed_mps) : roadLegs(spec.points,spec.speed_mps);
  let length = 0, period = 0;
  const edges = [];
  const legs = portions.map(({points,speed,duration}) => {
    const start = length;
    for (let i = 1; i < points.length; i++) {
      const a = points[i - 1], b = points[i], span = distance(a,b);
      if (span < 1e-7) continue;
      edges.push({a,b,start:length,end:length + span});
      length += span;
    }
    const time = duration ?? (length - start) / speed;
    const leg = {start, length:length - start, timeStart:period, timeEnd:period + time};
    period += time;
    return leg;
  });
  return {legs,edges,length,period,phase:spec.phase,clearance:0};
}

function pointAt({edges,length}, distance) {
  const d = (distance % length + length) % length;
  let low = 0, high = edges.length - 1;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (d < edges[mid].end) high = mid;
    else low = mid + 1;
  }
  const {a,b,start,end} = edges[low];
  const t = (d - start) / (end - start);
  return [a[0] + (b[0] - a[0]) * t,a[1] + (b[1] - a[1]) * t];
}

export function sampleTruckRoute(route, seconds) {
  const time = (seconds + route.phase * route.period) % route.period;
  const leg = route.legs.find(row => time < row.timeEnd);
  const d = leg.start + leg.length * (time - leg.timeStart) / (leg.timeEnd - leg.timeStart);
  const [x,z] = pointAt(route,d);
  // Sample a short chord across the current point to ease yaw across source vertices.
  const [ax,az] = pointAt(route,d - 0.58), [bx,bz] = pointAt(route,d + 0.58);
  const heading_deg = (Math.atan2(bx - ax, az - bz) * 180 / Math.PI + 360) % 360;
  return {x,z,heading_deg};
}
