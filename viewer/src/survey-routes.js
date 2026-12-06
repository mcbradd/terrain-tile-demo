import {sampleTruckRoute, timedRoute} from './truck-routes.js';

function surveyLeg(points,speed,size,clearance) {
  return {points,speed,size,clearance};
}

function trailTurn(a,b,speed,size,clearance) {
  const length = Math.hypot(b[0] - a[0],b[1] - a[1]);
  const [dx,dz] = [(b[0] - a[0]) / length,(b[1] - a[1]) / length];
  // A small airborne teardrop continues past the trail waypoint before returning.
  const points = Array.from({length:33}, (_,i) => {
    const t = i / 32, along = 32 * Math.sin(Math.PI * t), side = 20 * (1 + t) * Math.sin(Math.PI * t) ** 2;
    return [b[0] + dx * along - dz * side,b[1] + dz * along + dx * side];
  });
  return surveyLeg(points,speed,size,clearance);
}

export function surveyPlans(spec,displayScale) {
  const {points,speed_mps:speed,clearance_m:clearance,recharge} = spec;
  const size = Math.min(displayScale,14);
  const reverse = points.toReversed();
  const finish = [trailTurn(points.at(-2),points.at(-1),speed,size,clearance),
    surveyLeg(reverse,speed,size,clearance),trailTurn(points[1],points[0],speed,size,clearance)];
  const normal = timedRoute([surveyLeg(points,speed,size,clearance),...finish]);
  if (!recharge) return {normal};

  const {split,site} = recharge;
  const pad = site.anchor;
  const arrival = points[split];
  const heading = (Math.atan2(pad[0] - arrival[0],arrival[1] - pad[1]) * 180 / Math.PI + 360) % 360;
  const cruise = Math.max(clearance,4 + Math.min(displayScale,site.scale_limit) * 3.5);
  const padSize = Math.min(size,Math.min(displayScale,site.scale_limit) * 0.6);
  const charge = timedRoute([
    surveyLeg(points.slice(0,split + 1),speed,size,clearance),
    {...surveyLeg([arrival,pad],speed,size,clearance),endClearance:cruise},
    {points:[pad],duration:5,size,endSize:padSize,clearance:cruise,endClearance:0.4,heading},
    {points:[pad],duration:12,size:padSize,clearance:0.4,heading},
    {points:[pad],duration:5,size:padSize,endSize:size,clearance:0.4,endClearance:cruise,heading},
    {...surveyLeg([pad,points[split + 1]],speed,size,cruise),endClearance:clearance},
    surveyLeg(points.slice(split + 1),speed,size,clearance),
    ...finish,
  ]);
  return {normal,charge,siteKey:site.anchor.join(','),
    arrival:charge.legs[2].timeStart,departure:charge.legs[4].timeEnd};
}

export function campReserved(trucks,siteKey,start,end) {
  return trucks.some(({route}) => route.legs.some(leg => {
    if (leg.siteKey !== siteKey) return false;
    const offset = route.phase * route.period;
    const cycle = Math.floor((start + offset - leg.timeEnd) / route.period) + 1;
    return cycle * route.period + leg.timeStart <= end + offset;
  }));
}

export function surveyPose(plans,state,seconds,trucks,phase) {
  if (!plans.charge) return sampleTruckRoute(plans.normal,seconds + phase * plans.normal.period);
  if (state.start === undefined) state.start = -phase * plans.normal.period;
  let trip;
  while (true) {
    if (state.charging === undefined) {
      state.charging = Boolean(plans.charge && !campReserved(trucks,plans.siteKey,
        state.start + plans.arrival - 4,state.start + plans.departure + 4));
    }
    trip = state.charging ? plans.charge : plans.normal;
    if (seconds < state.start + trip.period) break;
    state.start += trip.period;
    state.charging = undefined;
  }
  return sampleTruckRoute(trip,seconds - state.start);
}
