import {sampleTruckRoute} from './truck-routes.js';
import {sweptTrafficStep} from './traffic.js';

const distance = (a,b) => Math.hypot(b.x - a.x,b.z - a.z);
const rejoinTimes = [3,6,12,24,40];

// Clip the segment against a rectangle. A touching segment is also blocked.
function crosses(a,b,box) {
  let begin = 0, end = 1;
  for (const axis of ['x','z']) {
    const delta = b[axis] - a[axis];
    const lo = box.min[axis], hi = box.max[axis];
    if (!delta) {
      if (a[axis] < lo || a[axis] > hi) return false;
      continue;
    }
    const first = (lo - a[axis]) / delta, last = (hi - a[axis]) / delta;
    begin = Math.max(begin,Math.min(first,last));
    end = Math.min(end,Math.max(first,last));
    if (begin > end) return false;
  }
  return true;
}

function detour(start, goal, boxes, radius, scale, half) {
  const reach = Math.max(35, radius * 3);
  const rectangles = [];
  for (const box of boxes) {
    const min = {x:box.min.x * scale + half,z:box.min.z * scale + half};
    const max = {x:box.max.x * scale + half,z:box.max.z * scale + half};
    const sides = [min.x - start.x, start.x - max.x, min.z - start.z, start.z - max.z];
    const separation = Math.max(...sides);
    if (separation <= 0) continue;
    if (max.x < Math.min(start.x,goal.x) - reach || min.x > Math.max(start.x,goal.x) + reach ||
        max.z < Math.min(start.z,goal.z) - reach || min.z > Math.max(start.z,goal.z) + reach) continue;
    // Reduce padding only on the side the truck already occupies. Keep full clearance at the corners.
    const nearSide = sides.indexOf(separation);
    const padding = radius + 1;
    const edge = index => index === nearSide ? Math.min(padding,separation * 0.98) : padding;
    rectangles.push({
      min:{x:min.x - edge(0),z:min.z - edge(2)},
      max:{x:max.x + edge(1),z:max.z + edge(3)},
    });
  }
  if (rectangles.some(box => crosses(goal,goal,box))) return null;
  const withinMap = p => p.x >= 0 && p.z >= 0 && p.x <= 2 * half && p.z <= 2 * half;
  const corners = rectangles.flatMap(({min,max}) => [
    {x:min.x - 0.5,z:min.z - 0.5}, {x:max.x + 0.5,z:min.z - 0.5},
    {x:max.x + 0.5,z:max.z + 0.5}, {x:min.x - 0.5,z:max.z + 0.5},
  ]).filter(p => withinMap(p) && rectangles.every(box => !crosses(p,p,box)));
  const points = [start,goal,...corners];
  const costs = points.map(() => Infinity);
  const previous = points.map(() => -1);
  const open = new Set([0]);
  const closed = new Set();
  const yaw = start.heading_deg * Math.PI / 180;
  const right = {x:Math.cos(yaw),z:Math.sin(yaw)};
  costs[0] = 0;
  while (open.size) {
    let best = -1, score = Infinity;
    for (const index of open) {
      const estimate = costs[index] + distance(points[index],goal);
      if (estimate < score) [best,score] = [index,estimate];
    }
    if (best === 1) {
      const path = [];
      for (let index = best; index !== 0; index = previous[index]) path.unshift(points[index]);
      return path;
    }
    open.delete(best);
    closed.add(best);
    const from = points[best];
    for (let index = 1; index < points.length; index++) {
      if (closed.has(index)) continue;
      const to = points[index];
      const leftTurn = best === 0 && (to.x - start.x) * right.x + (to.z - start.z) * right.z < 0;
      const cost = costs[best] + distance(from,to) + (leftTurn ? radius * 0.2 : 0);
      if (cost >= costs[index] || rectangles.some(box => crosses(from,to,box))) continue;
      costs[index] = cost;
      previous[index] = best;
      open.add(index);
    }
  }
  return null;
}

export function advanceTruck(route, current, navigation, dt, boundsAt, boxes, {scale,half,radius}, sweep) {
  if (navigation.reverseTime > 0) {
    const step = 12 * dt;
    const heading = current.heading_deg * Math.PI / 180;
    const reversed = sweptTrafficStep(current,{
      ...current,x:current.x - Math.sin(heading) * step,z:current.z + Math.cos(heading) * step,
    },boundsAt,boxes,sweep);
    navigation.reverseTime = reversed ? navigation.reverseTime - dt : 0;
    return reversed ?? current;
  }
  navigation.retry = Math.max(0,(navigation.retry ?? 0) - dt);
  const onRoute = sampleTruckRoute(route,navigation.time + dt);
  if (!navigation.path) {
    const next = navigation.offRoute ? null : sweptTrafficStep(current,onRoute,boundsAt,boxes,sweep);
    let clearAhead = true;
    if (next && navigation.retry === 0 && distance(current,next) > 0.001) {
      const speed = Math.max(8,distance(current,next) / dt);
      const horizon = Math.min(12,Math.max(1.5,radius / speed));
      for (const fraction of [0.33,0.66,1]) {
        const lookahead = sampleTruckRoute(route,navigation.time + horizon * fraction);
        const bounds = boundsAt(lookahead);
        if (boxes.some(box => box.intersectsBox(bounds))) {
          clearAhead = false;
          break;
        }
      }
      navigation.retry = clearAhead ? 0.2 : 0;
    }
    if (next && clearAhead) {
      navigation.time += dt;
      return next;
    }
    if (navigation.retry > 0) return current;
    navigation.retry = 0.65;
    const cruise = Math.max(8,distance(sampleTruckRoute(route,navigation.time),onRoute) / dt);
    const bounds = boundsAt(current);
    const low = bounds.min.y, high = bounds.max.y;
    const nearby = boxes.filter(box => box.min.y <= high + radius / scale && box.max.y >= low - radius / scale);
    for (const offset of rejoinTimes) {
      const time = navigation.time + offset;
      const goal = sampleTruckRoute(route,time);
      if (distance(current,goal) < radius * 1.5 || boxes.some(box => box.intersectsBox(boundsAt(goal)))) continue;
      const path = detour(current,goal,nearby,radius,scale,half);
      if (!path || (path.length === 1 && !navigation.offRoute)) continue;
      navigation.path = path;
      navigation.offRoute = true;
      navigation.mergeTime = time;
      navigation.speed = Math.min(38,cruise);
      navigation.blocked = 0;
      break;
    }
    if (!navigation.path) {
      if (next) {
        navigation.failedPlans = 0;
        navigation.time += dt;
        return next;
      }
      navigation.failedPlans = (navigation.failedPlans ?? 0) + 1;
      if (navigation.failedPlans >= 2) {
        navigation.reverseTime = 1;
        navigation.offRoute = true;
        navigation.failedPlans = 0;
      }
    } else {
      navigation.failedPlans = 0;
    }
  }

  if (!navigation.path) return current;
  const target = navigation.path[0];
  const gap = distance(current,target);
  const step = Math.min(gap,navigation.speed * dt);
  const heading = gap > 0.001 ? Math.atan2(target.x - current.x,current.z - target.z) * 180 / Math.PI
    : target.heading_deg ?? current.heading_deg;
  const yaw = ((heading - current.heading_deg + 900) % 360) - 180;
  const maxTurn = 120 * dt;
  const amount = gap ? step / gap : 1;
  const goal = navigation.path.length === 1 && amount === 1;
  const next = sweptTrafficStep(current,{
    ...current,x:current.x + (target.x - current.x) * amount,z:current.z + (target.z - current.z) * amount,
    heading_deg:(current.heading_deg + Math.max(-maxTurn,Math.min(yaw,maxTurn)) + 360) % 360,
    displayScale:goal ? target.displayScale : current.displayScale,
  },boundsAt,boxes,sweep);
  if (!next) {
    navigation.blocked += dt;
    if (navigation.blocked >= 0.65) {
      navigation.path = null;
      navigation.retry = 0;
      navigation.reverseTime = 1;
    }
    return current;
  }
  navigation.blocked = 0;
  if (amount === 1) {
    navigation.path.shift();
    if (!navigation.path.length) {
      const aligned = {...next,heading_deg:target.heading_deg};
      const yawDelta = ((aligned.heading_deg - next.heading_deg + 540) % 360) - 180;
      if (Math.abs(yawDelta) > maxTurn) {
        navigation.path.push(target);
      } else {
        navigation.path = null;
        navigation.time = navigation.mergeTime;
        navigation.offRoute = false;
      }
    }
  }
  return next;
}
