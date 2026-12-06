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

function roadLegs(points, speed, size) {
  const result = [];
  let straight = [points[0]];
  for (let i = 1; i < points.length - 1; i++) {
    const [before, at, after] = points.slice(i - 1,i + 2);
    const approach = direction(before,at), departure = direction(at,after);
    const angle = Math.acos(Math.min(1,Math.max(-1,approach[0] * departure[0] + approach[1] * departure[1])));
    if (angle < 0.08) {
      straight.push(at);
      continue;
    }
    const span = Math.min(10, distance(before,at) * 0.38, distance(at,after) * 0.38);
    const a = add(at,approach,-span), b = add(at,departure,span);
    const cornerSpeed = Math.min(speed,Math.max(1.1,0.8 * span / angle));
    result.push({points:[...straight,a],speed,size},
      {points:curve(a,add(a,approach,span * 0.66),add(b,departure,-span * 0.66),b,16),
        speed:cornerSpeed,size});
    straight = [b];
  }
  result.push({points:[...straight,points.at(-1)],speed,size});
  return result;
}

function driveway(junction, gate, roadHeading, inward) {
  const delta = [gate[0] - junction[0],gate[1] - junction[1]];
  const bend = Math.min(34,Math.max(7,(delta[0] * inward[0] + delta[1] * inward[1]) * 0.3));
  const elbow = add(add(junction,roadHeading,bend),inward,bend);
  const handle = Math.min(bend,distance(elbow,gate) * 0.32);
  return [
    ...curve(junction,add(junction,roadHeading,bend * 0.6),add(elbow,inward,-bend * 0.6),elbow,20),
    ...curve(elbow,add(elbow,inward,handle),add(gate,inward,-handle),gate,40).slice(1),
  ];
}

function stationLegs(site, arriveFrom, leaveToward, displayScale, roadSize) {
  const {anchor,front,depth,junction,radius:r} = site;
  const fullSize = Math.min(displayScale,site.scale_limit);
  const side = across(front);
  const local = (u,v) => add(add(anchor,side,u * fullSize),front,v * fullSize);
  const inbound = local(-r,depth + 0.8);
  const outbound = local(r,depth + 0.8);
  const parked = local(-r,-depth + 3.8);
  const exit = local(r,-depth + 3.8);
  const drivewayDuration = Math.max(2, distance(anchor,junction) / 21);
  const inward = opposite(front);
  const turn = Array.from({length:33}, (_, i) => {
    const angle = Math.PI * i / 32;
    return local(-r * Math.cos(angle),-depth + 3.8 - r * Math.sin(angle));
  });
  const siteKey = anchor.join(',');
  return [
    {points:driveway(junction,inbound,direction(arriveFrom,junction),inward),
      duration:drivewayDuration,size:roadSize,endSize:fullSize,turnAware:true},
    {points:[inbound,parked],speed:2.8 * fullSize,size:fullSize,siteKey},
    {points:[parked],duration:3,size:fullSize,siteKey},
    {points:turn,speed:2.2 * fullSize,size:fullSize,siteKey},
    {points:[exit,outbound],speed:2.8 * fullSize,size:fullSize,siteKey},
    {points:driveway(junction,outbound,direction(leaveToward,junction),inward).toReversed(),
      duration:drivewayDuration,size:fullSize,endSize:roadSize,turnAware:true},
  ];
}

export function truckRoute(spec, scale) {
  const {station,target,outward,homeward,reverses,speed_mps:speed} = spec;
  const size = Math.min(10,scale);
  const intersectionTurn = points => ({
    points:turnaround(points.at(-1),direction(points.at(-2),points.at(-1)),12),speed:5,size,
  });
  if (!station && !reverses) {
    // Start the repeating clock inside a road link so the loop seam has no corner.
    const seam = outward[0].map((value,axis) => (value + outward[1][axis]) / 2);
    return timedRoute(roadLegs([seam,...outward.slice(1),...homeward.slice(1),seam],speed,size),spec.phase);
  }
  const portions = [
    ...(station ? stationLegs(station,homeward.at(-2),outward[1],scale,size) : []),
    ...roadLegs(outward,speed,size),
    ...(target ? stationLegs(target,outward.at(-2),homeward[1],scale,size) : [intersectionTurn(outward)]),
    ...roadLegs(homeward,speed,size),
    ...(station ? [] : [intersectionTurn(homeward)]),
  ];
  return timedRoute(portions,spec.phase);
}

export function timedRoute(portions, phase = 0) {
  let length = 0, period = 0;
  const edges = [];
  const legs = portions.map(({points,speed,duration,size,endSize = size,clearance = 0,endClearance = clearance,heading,siteKey,turnAware}) => {
    const start = length;
    const pace = turnAware ? [{weight:0,distance:start}] : null;
    let prior;
    for (let i = 1; i < points.length; i++) {
      const a = points[i - 1], b = points[i], span = distance(a,b);
      if (span < 1e-7) continue;
      edges.push({a,b,start:length,end:length + span});
      length += span;
      if (pace) {
        const v = direction(a,b);
        const angle = prior ? Math.abs(Math.atan2(prior[0] * v[1] - prior[1] * v[0],prior[0] * v[0] + prior[1] * v[1])) : 0;
        pace.push({weight:pace.at(-1).weight + span + 12 * angle,distance:length});
        prior = v;
      }
    }
    const time = duration ?? (length - start) / speed;
    const leg = {start,length:length - start,timeStart:period,timeEnd:period + time,
      size,endSize,clearance,endClearance,heading,siteKey,pace};
    period += time;
    return leg;
  });
  return {legs,edges,length,period,phase,clearance:0};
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
  const progress = (time - leg.timeStart) / (leg.timeEnd - leg.timeStart);
  let d = leg.start + leg.length * progress;
  if (leg.pace) {
    const weight = leg.pace.at(-1).weight * progress;
    const index = leg.pace.findIndex(node => node.weight > weight);
    if (index > 0) {
      const a = leg.pace[index - 1], b = leg.pace[index];
      d = a.distance + (b.distance - a.distance) * (weight - a.weight) / (b.weight - a.weight);
    }
  }
  const [x,z] = pointAt(route,d);
  // Sample a short chord across the current point to ease yaw across source vertices.
  const [ax,az] = pointAt(route,d - 0.58), [bx,bz] = pointAt(route,d + 0.58);
  const heading_deg = leg.heading ?? (Math.atan2(bx - ax, az - bz) * 180 / Math.PI + 360) % 360;
  const t = progress * progress * (3 - 2 * progress);
  return {x,z,heading_deg,displayScale:leg.size + (leg.endSize - leg.size) * t,
    clearance:leg.clearance + (leg.endClearance - leg.clearance) * t};
}
