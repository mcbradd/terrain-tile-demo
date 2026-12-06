import {Box3} from 'three';

// Test the entire frame's swept bounds, including an intermediate rotation.
export function trafficStep(current, desired, boundsAt, obstacles, sweep = new Box3()) {
  const dx = desired.x - current.x;
  const dz = desired.z - current.z;
  const yaw = ((desired.heading_deg - current.heading_deg + 540) % 360) - 180;
  const start = boundsAt(current).clone();

  // Try the route first, then steer to the right or left at the same speed.
  const turns = dx || dz ? [0, 45, -45, 90, -90, 135, -135] : [0];
  for (const turn of turns) {
    const angle = turn * Math.PI / 180;
    const x = current.x + dx * Math.cos(angle) - dz * Math.sin(angle);
    const z = current.z + dx * Math.sin(angle) + dz * Math.cos(angle);
    const heading = current.heading_deg + Math.max(-8, Math.min(8, yaw + turn));
    const next = {...desired, x, z, heading_deg:(heading + 360) % 360};
    if (sweptTrafficStep(current,next,boundsAt,obstacles,sweep,start)) return next;
  }
  return current;
}

export function sweptTrafficStep(current, next, boundsAt, obstacles, sweep = new Box3(), start = boundsAt(current).clone()) {
  const middle = {
    x:(next.x + current.x) / 2, z:(next.z + current.z) / 2,
    heading_deg:current.heading_deg + (((next.heading_deg - current.heading_deg + 540) % 360) - 180) / 2,
    displayScale:(current.displayScale + next.displayScale) / 2,
    clearance:(current.clearance + next.clearance) / 2,
  };
  sweep.copy(start).union(boundsAt(middle)).union(boundsAt(next));
  return obstacles.every(box => !box.intersectsBox(sweep)) ? next : null;
}
