import assert from 'node:assert/strict';
import {chromium} from 'playwright';
import {fieldRoute, sampleFieldRoute} from '../../viewer/src/field-routes.js';
import {truckRoute, sampleTruckRoute} from '../../viewer/src/truck-routes.js';

const base = new URL(process.argv[2]);
const ids = ['ent_vehicle_wheeled_a', 'ent_uas_quad_a', 'ent_mast_comms_a',
  'ent_tank_water_a', 'ent_canopy_shade_a', 'ent_generator_portable_a', 'ent_fence_segment_a'];
const counts = [10,10,10,10,10,10,19];
const angleDifference = (a,b) => Math.abs((a - b + 540) % 360 - 180);

function onSegment([x,z], [ax,az], [bx,bz]) {
  const dx = bx - ax, dz = bz - az;
  const t = ((x - ax) * dx + (z - az) * dz) / (dx * dx + dz * dz);
  return t >= 0 && t <= 1 && Math.hypot(x - ax - dx * t,z - az - dz * t) < 1e-5;
}

function checkTruck(entry, source) {
  const spec = {...entry.route,phase:0};
  const station = spec.station;
  if (station) {
    assert.ok(source.parts.some(points => points.slice(1).some((b,i) =>
      station.road.every(point => onSegment(point,points[i],b)))), 'Both junctions sit on one source road segment');
  }
  for (const display of [1,20,40,80]) {
    const scale = Math.min(display,entry.field_scale_limit ?? Infinity);
    const route = truckRoute(spec,scale);
    const at = seconds => sampleTruckRoute(route,seconds);
    for (const {timeEnd} of route.legs) {
      assert.ok(angleDifference(at(timeEnd - 0.001).heading_deg,at(timeEnd + 0.001).heading_deg) < 8,
        'Truck yaw stays continuous at maneuver transitions');
    }
    const turnLegs = station ? [4,8,10] : [1,3];
    for (const index of turnLegs) {
      const {timeStart,timeEnd} = route.legs[index];
      assert.ok(angleDifference(at(timeStart).heading_deg,at(timeEnd).heading_deg) > 150,
        'The truck makes a forward U-turn');
    }
    if (!station) continue;
    const {road,depth,radius,anchor:[ax,az],front:[fx,fz]} = station;
    for (const [time,[x,z]] of [[route.legs[1].timeStart,road[1]], [route.legs[6].timeEnd,road[2]]]) {
      const sample = at(time);
      assert.ok(Math.hypot(sample.x - x,sample.z - z) < 1e-6,'Road joins stay fixed');
    }
    const parked = route.legs[3];
    assert.ok(Math.abs(parked.timeEnd - parked.timeStart - 3) < 1e-9);
    assert.deepEqual(at(parked.timeStart + 0.1),at(parked.timeEnd - 0.1));
    for (const [lane,index,reversed] of [[-1,2,false],[1,5,true]]) {
      const aisle = route.legs[index];
      const fraction = 0.8 / (2 * depth + 0.8 - 3.8);
      const t = reversed ? 1 - fraction : fraction;
      const {x,z} = at(aisle.timeStart + t * (aisle.timeEnd - aisle.timeStart));
      assert.ok(Math.abs((x - ax) * fx + (z - az) * fz - depth * scale) < 1e-6);
      assert.ok(Math.abs((x - ax) * fz - (z - az) * fx - lane * radius * scale) < 1e-6);
    }
  }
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
    const [scene, travel] = await Promise.all([get('field-scene.json'),get('travel.json')]);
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
      const source = travel.features.find(row => row.sourceId === entry.route.source_id);
      assert.equal(source.kind,entry.entity === ids[0] ? 'road' : 'trail');
      if (entry.entity === ids[0]) {
        checkTruck(entry,source);
        if (entry.route.station) continue;
      } else {
        const route = fieldRoute({...entry.route,phase:0});
        const forward = sampleFieldRoute(route, 1);
        const reverse = sampleFieldRoute(route, 2 * route.length / route.speed - 1);
        assert.ok(Math.hypot(forward.x - reverse.x, forward.z - reverse.z) < 1e-6);
        assert.equal(angleDifference(reverse.heading_deg,forward.heading_deg),180);
      }
      assert.ok(source.parts.some(part => {
        const unique = part.filter(([x,z],i) => !i || x !== part[i-1][0] || z !== part[i-1][1]);
        return JSON.stringify(unique) === JSON.stringify(entry.route.points);
      }));
    }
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
    console.log(aoi + ' rendered five fenced stations and 79 props. Road joins, gate crossings, stops and U-turns passed.');
  }
  assert.deepEqual(errors,[]);
} finally {
  await browser.close();
}
