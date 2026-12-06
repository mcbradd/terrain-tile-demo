import assert from 'node:assert/strict';
import {chromium} from 'playwright';
import {Box3, Vector3} from 'three';
import {trafficStep} from '../../viewer/src/traffic.js';

const origin = {x:0,z:0,heading_deg:0,displayScale:1,clearance:0};
const boundsAt = ({x,z,clearance}) => new Box3(
  new Vector3(x - 0.5,clearance,z - 0.5),new Vector3(x + 0.5,clearance + 1,z + 0.5));
const wall = new Box3(new Vector3(0.6,0,-10),new Vector3(0.8,1,10));
const farSide = {...origin,x:2};
assert.ok(trafficStep(origin,farSide,boundsAt,[wall]).x < wall.min.x,
  'A step whose destination is beyond a thin obstacle must still check the swept path');
const overhead = {...origin,clearance:2};
assert.equal(trafficStep(overhead,{...overhead,x:2},boundsAt,[wall]).x,2,
  'A flight with vertical clearance can pass over a ground obstacle');

const base = new URL(process.argv[2]);
const browser = await chromium.launch({channel:'chrome',args:['--use-gl=angle','--use-angle=d3d11-warp']});
try {
  const page = await browser.newPage({viewport:{width:960,height:650}});
  const errors = [];
  page.on('pageerror',error => errors.push(error.message));
  for (const aoi of ['anza_borrego_01','st_helens_01']) {
    const url = new URL(base);
    url.searchParams.set('aoi',aoi);
    await page.goto(url.href);
    const vehicleIds = ['ent_vehicle_wheeled_a','ent_uas_quad_a'];
    await page.waitForFunction(({aoi,vehicleIds}) => {
      const app = window.tilepipe;
      if (app?.tile?.tile_id !== aoi || app.coverage !== 'settled' || app.rise !== 1) return false;
      const {entityGroup} = app.rendererResources();
      return vehicleIds.every(id => entityGroup.getObjectByName(id)?.count === 10);
    },{aoi,vehicleIds},{timeout:60000});
    const result = await page.evaluate(async vehicleIds => {
      const app = window.tilepipe;
      const groups = app.rendererResources().entityGroup.children.filter(mesh => mesh.name.startsWith('ent_'));
      const moving = new Set(vehicleIds);
      const makeBoxes = () => groups.flatMap(mesh => {
        if (!mesh.geometry.boundingBox) mesh.geometry.computeBoundingBox();
        const box = mesh.geometry.boundingBox;
        const matrix = mesh.matrix.clone();
        return Array.from({length:mesh.count},(_,i) => {
          mesh.getMatrixAt(i,matrix);
          return {id:mesh.name + '#' + i, moving:moving.has(mesh.name),
            shown:matrix.elements.some((value,index) => index < 12 && value !== 0),
            position:matrix.elements.slice(12,15),bounds:box.clone().applyMatrix4(matrix)};
        });
      });
      await new Promise(requestAnimationFrame);
      const initial = makeBoxes();
      if (initial.filter(body => body.moving).length !== 20) return {vehicles:initial.filter(body => body.moving).length};
      const moved = new Set();
      const truckId = vehicleIds[0];
      const progress = new Map(initial.filter(body => body.id.startsWith(truckId)).map(body =>
        [body.id,{position:body.position,time:0,longest:0}]));
      let elapsed = 0;
      let previous = performance.now();
      while (elapsed < 24) {
        const now = await new Promise(requestAnimationFrame);
        elapsed += Math.min(0.1,Math.max(0,(now - previous) / 1000));
        previous = now;
        const bodies = makeBoxes();
        for (const [i,body] of bodies.entries()) {
          if (!body.moving) continue;
          if (!body.shown) return {hidden:body.id};
          if (body.position.some((value,j) => Math.abs(value - initial[i].position[j]) > 0.0001)) moved.add(body.id);
          const truck = progress.get(body.id);
          if (truck) {
            const [x,,z] = body.position;
            truck.longest = Math.max(truck.longest,elapsed - truck.time);
            if (Math.hypot(x - truck.position[0],z - truck.position[2]) * app.tile.table.scale >= 1.2) {
              truck.position = body.position;
              truck.time = elapsed;
            }
          }
          const hit = bodies.find(other => other !== body && other.shown && body.bounds.intersectsBox(other.bounds));
          if (hit) return {collision:[body.id,hit.id]};
        }
      }
      return {moved:[...moved],pauses:[...progress].map(([id,truck]) => [id,truck.longest])};
    },vehicleIds);
    assert.ok(result.moved,JSON.stringify(result));
    for (const type of vehicleIds) {
      assert.ok(result.moved.filter(id => id.startsWith(type)).length >= 8,
        'Most vehicles of each type keep moving while others wait: ' + JSON.stringify(result));
    }
    assert.ok(result.pauses.every(([,seconds]) => seconds < 8),'Truck stopped making progress: ' + JSON.stringify(result.pauses));
    const longestPause = Math.max(...result.pauses.map(([,seconds]) => seconds));
    console.log(aoi + ' checked all 20 vehicles for overlaps. Longest truck pause: ' + longestPause.toFixed(1) + ' s.');
  }
  assert.deepEqual(errors,[]);
} finally {
  await browser.close();
}
