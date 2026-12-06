import assert from 'node:assert/strict';
import {chromium} from 'playwright';
import {truckRoute, sampleTruckRoute} from '../../viewer/src/truck-routes.js';
import {surveyPlans,campReserved,surveyPose} from '../../viewer/src/survey-routes.js';

const base = new URL(process.argv[2]);
const ids = ['ent_vehicle_wheeled_a', 'ent_uas_quad_a', 'ent_mast_comms_a',
  'ent_tank_water_a', 'ent_canopy_shade_a', 'ent_generator_portable_a', 'ent_fence_segment_a'];
const counts = [10,10,10,10,10,10,19];

function onSegment([x,z], [ax,az], [bx,bz]) {
  const dx = bx - ax, dz = bz - az;
  const t = ((x - ax) * dx + (z - az) * dz) / (dx * dx + dz * dz);
  const margin = 0.04 / Math.hypot(dx,dz);
  return t >= -margin && t <= 1 + margin && Math.hypot(x - ax - dx * t,z - az - dz * t) < 0.04;
}

function checkTruck(spec, roads, origin) {
  const square = ([x,z]) => [Math.floor((origin.E0 + x) / 1000),Math.floor((origin.N_top - z) / 1000)].join(',');
  const intersection = point => roads.reduce((arms,[a,b]) => arms + (onSegment(point,a,b)
    ? Math.min(Math.hypot(point[0]-a[0],point[1]-a[1]),Math.hypot(point[0]-b[0],point[1]-b[1])) < 0.04 ? 1 : 2 : 0),0) >= 3;
  for (const path of [spec.outward,spec.homeward]) {
    assert.ok(path.slice(1).every((point,i) => roads.some(([a,b]) => onSegment(path[i],a,b) && onSegment(point,a,b))));
  }
  const start = spec.outward[0], end = spec.outward.at(-1);
  if (spec.station) assert.deepEqual(start,spec.station.junction);
  else assert.ok(intersection(start),'Road-only trips start at an intersection');
  if (spec.target) {
    assert.deepEqual(end,spec.target.junction);
    assert.notDeepEqual(spec.target.anchor,spec.station.anchor);
  } else {
    assert.ok(intersection(end),'The destination is a mapped intersection');
    assert.notEqual(square(start),square(end));
  }

  for (const display of [1,20,40,80]) {
    const route = truckRoute({...spec,phase:0},display);
    const at = seconds => sampleTruckRoute(route,seconds);
    const roadLeg = route.legs.find(leg => !leg.siteKey && !leg.pace);
    assert.equal(at((roadLeg.timeStart + roadLeg.timeEnd) / 2).displayScale,display);
    let previous = at(0);
    for (let t = 0.05; t <= route.period + 0.05; t += 0.05) {
      const pose = at(t);
      const yaw = Math.abs((pose.heading_deg - previous.heading_deg + 540) % 360 - 180);
      assert.ok(yaw < 18,'Truck rotation stays gradual between frames, including the route seam');
      previous = pose;
    }
    for (const [index,leg] of route.legs.entries()) {
      assert.ok(Object.values(at((leg.timeStart + leg.timeEnd) / 2)).every(Number.isFinite));
      if (!leg.siteKey || leg.length) continue;
      const site = [spec.station,spec.target].find(row => row?.anchor.join(',') === leg.siteKey);
      const {depth,front:[fx,fz],anchor:[ax,az]} = site;
      assert.equal(at((leg.timeStart + leg.timeEnd) / 2).displayScale,Math.min(display,site.scale_limit));
      const aisle = route.legs[index - 1];
      const fraction = 0.8 / (2 * depth - 3);
      const {x,z} = at(aisle.timeStart + fraction * (aisle.timeEnd - aisle.timeStart));
      assert.ok(Math.abs((x - ax) * fx + (z - az) * fz - depth * Math.min(display,site.scale_limit)) < 1e-6);
      assert.ok(Math.abs(leg.timeEnd - leg.timeStart - 3) < 1e-9);
      assert.deepEqual(at(leg.timeStart + 0.1),at(leg.timeEnd - 0.1));
    }
  }
}

function checkRecharging(scene) {
  const trucks = scene.instances.filter(row => row.route?.driving).map(row => ({route:truckRoute(row.route,80)}));
  const booked = new Set();
  let charges = 0;
  for (const {route} of scene.instances.filter(row => row.route?.recharge)) {
    const plan = surveyPlans(route,80);
    for (const display of [1,20,40,80]) {
      const {normal,charge} = surveyPlans(route,display);
      const rechargeStop = charge.legs.find(leg => leg.length === 0 && leg.endClearance === leg.clearance);
      assert.equal(sampleTruckRoute(normal,0).displayScale,display);
      assert.equal(sampleTruckRoute(charge,rechargeStop.timeStart + 1).displayScale,Math.min(display,route.recharge.site.scale_limit));
    }
    assert.ok(!booked.has(plan.siteKey),'Each charger has a single aircraft assignment');
    booked.add(plan.siteKey);
    assert.ok(scene.instances.some(row => row.entity === ids[5] && row.field_anchor?.join(',') === plan.siteKey));
    const occupied = {route:{period:240,phase:0,legs:[{siteKey:plan.siteKey,timeStart:0,timeEnd:240}]}};
    const blocked = {};
    surveyPose(plan,blocked,0,[occupied],0);
    assert.equal(blocked.charging,false);
    const state = {};
    for (let t = 0; t <= 3600; t += 2) {
      const pose = surveyPose(plan,state,t,trucks,route.phase);
      if (pose.clearance <= 0.45) {
        assert.ok(!campReserved(trucks,plan.siteKey,t,t),'Aircraft lands only at an unoccupied camp');
        assert.ok(Math.hypot(pose.x-route.recharge.site.anchor[0],pose.z-route.recharge.site.anchor[1]) < 1e-6);
        charges++;
        break;
      }
    }
  }
  assert.ok(charges > 0,'At least one survey flight completes a charge on each map');
}
const browser = await chromium.launch({channel:'chrome', args:['--use-gl=angle','--use-angle=d3d11-warp']});
try {
  const page = await browser.newPage({viewport:{width:1440,height:900}});
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  for (const aoi of ['anza_borrego_01', 'st_helens_01']) {
    const url = new URL(base);
    url.searchParams.set('aoi',aoi);
    await page.goto(url.href);
    const get = async name => {
      const response = await page.request.get(new URL('data/' + aoi + '/' + name,base).href);
      assert.equal(response.status(),200);
      return response.json();
    };
    const [scene, travel, tile] = await Promise.all([get('field-scene.json'),get('travel.json'),get('tile.json')]);
    const roads = travel.features.filter(row => row.kind === 'road').flatMap(row => row.parts)
      .flatMap(part => part.slice(1).map((b,i) => [part[i],b]));
    assert.equal(scene.aoi,aoi);
    assert.equal(scene.instances.length,79);
    for (const [index,id] of ids.entries()) {
      assert.equal(scene.instances.filter(row => row.entity === id).length,counts[index],id);
    }
    const stations = Object.groupBy(scene.instances.filter(row => row.field_anchor),row => row.field_anchor.join(','));
    assert.equal(Object.keys(stations).length,5);
    let compact = 0;
    for (const rows of Object.values(stations)) {
      const fences = rows.filter(row => row.entity === ids[6]);
      const truck = rows.find(row => row.route?.station);
      assert.ok(truck);
      assert.equal(new Set(rows.map(row => [row.x,row.z].join(','))).size,rows.length);
      if (fences.length === 3) {
        compact++;
        assert.equal(rows.length,5,'Compact site contains a single canopy and service truck');
        assert.ok(fences.every(row => row.span_m === fences[0].span_m),'Compact fence has three equal sides');
      } else assert.equal(fences.length,4);
    }
    assert.equal(compact,1);
    for (const entry of scene.instances) {
      assert.ok(entry.x >= 0 && entry.x <= 10240 && entry.z >= 0 && entry.z <= 10240);
      if (!entry.route) continue;
      if (entry.route.driving) {
        checkTruck(entry.route,roads,tile.origin);
        continue;
      }
      const source = travel.features.find(row => row.sourceId === entry.route.source_id);
      assert.equal(source.kind,'trail');
      assert.ok(source.parts.some(part => entry.route.points.every(([x,z]) =>
        part.some(([a,b]) => x === a && z === b))));
    }
    checkRecharging(scene);
    await page.waitForFunction(({aoi,ids,counts}) => {
      const app = window.tilepipe;
      if (app?.tile?.tile_id !== aoi || app.coverage !== 'settled') return false;
      const meshes = app.rendererResources().entityGroup.children;
      return ids.every((id,index) => meshes.some(mesh => mesh.name === id && mesh.count === counts[index]));
    },{aoi,ids,counts},{timeout:60000});
    const positions = () => page.evaluate(ids => {
      const group = window.tilepipe.rendererResources().entityGroup;
      return ids.map(id => Array.from(group.getObjectByName(id).instanceMatrix.array.slice(12,15)));
    },ids);
    const before = await positions();
    await page.waitForFunction(({ids,before}) => {
      const group = window.tilepipe.rendererResources().entityGroup;
      return ids.slice(0,2).every((id,index) => {
        const current = group.getObjectByName(id).instanceMatrix.array;
        return Math.hypot(current[12] - before[index][0], current[14] - before[index][2]) > 0.00001;
      });
    },{ids,before},{timeout:15000});
    assert.deepEqual((await positions()).slice(2),before.slice(2));
    console.log(aoi + ' passed mapped destinations, gate crossings, trail movement and empty-camp recharging.');
  }
  assert.deepEqual(errors,[]);
} finally {
  await browser.close();
}
