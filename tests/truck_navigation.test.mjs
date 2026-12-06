import assert from 'node:assert/strict';
import {Box3,Vector3} from 'three';
import {advanceTruck} from '../viewer/src/truck-navigation.js';
import {sampleTruckRoute,timedRoute} from '../viewer/src/truck-routes.js';

const wall = new Box3(new Vector3(3,0,-4),new Vector3(8,1,4));
const boundsAt = ({x,z}) => new Box3(new Vector3(x-101,0,z-101),new Vector3(x-99,1,z-99));
const route = timedRoute([
  {points:[[100,100],[145,100]],speed:10,size:1},
  {points:[[145,100],[145,130],[100,130],[100,100]],speed:10,size:1},
]);
const state = {time:0};
let truck = sampleTruckRoute(route,0);
let cleared = false;
for (let step=0;step<230;step++) {
  const previous = truck;
  truck = advanceTruck(route,truck,state,1/30,boundsAt,[wall],{scale:1,half:100,radius:Math.SQRT2});
  assert.ok(!boundsAt(truck).intersectsBox(wall),'Truck must not overlap the wall');
  assert.ok(Math.hypot(truck.x-previous.x,truck.z-previous.z) < 1.3,'Truck must not jump during a detour');
  cleared ||= truck.x > 110 && Math.abs(truck.z-100) < 0.001 && !state.offRoute;
}
assert.ok(cleared,'Truck must pass the obstacle and rejoin its route. Final position: ' + JSON.stringify(truck));

const reverse = timedRoute([
  {points:[[135,100],[95,100]],speed:10,size:1},
  {points:[[95,100],[95,70],[135,70],[135,100]],speed:10,size:1},
]);
const headOn = [route,reverse].map(route => ({route,pose:sampleTruckRoute(route,0),navigation:{time:0}}));
for (let step=0;step<210;step++) {
  for (const [index,vehicle] of headOn.entries()) {
    vehicle.pose = advanceTruck(vehicle.route,vehicle.pose,vehicle.navigation,1/30,boundsAt,
      [boundsAt(headOn[1-index].pose)],{scale:1,half:100,radius:Math.SQRT2});
    assert.ok(!boundsAt(headOn[0].pose).intersectsBox(boundsAt(headOn[1].pose)),'Head-on trucks must stay separated');
  }
}
assert.ok(headOn[0].navigation.time > 3 && headOn[1].navigation.time > 3,
  'Both trucks should continue along their routes after a head-on encounter');
