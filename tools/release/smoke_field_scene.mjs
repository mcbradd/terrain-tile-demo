import assert from 'node:assert/strict';
import {chromium} from 'playwright';
import {fieldRoute, sampleFieldRoute} from '../../viewer/src/field-routes.js';

const base = new URL(process.argv[2]);
const ids = ['ent_vehicle_wheeled_a', 'ent_uas_quad_a', 'ent_mast_comms_a',
  'ent_tank_water_a', 'ent_canopy_shade_a', 'ent_generator_portable_a', 'ent_fence_segment_a'];
const browser = await chromium.launch({channel:'chrome', args:['--use-gl=angle','--use-angle=d3d11-warp']});
try {
  const page = await browser.newPage({viewport:{width:1440,height:900}});
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(base.href);
  for (const aoi of ['anza_borrego_01', 'st_helens_01']) {
    if (aoi !== 'anza_borrego_01') {
      await page.keyboard.press('Shift');
      await page.getByRole('combobox',{name:'Place',exact:true}).selectOption(aoi);
    }
    const get = async name => {
      const response = await page.request.get(new URL('data/' + aoi + '/' + name,base).href);
      assert.equal(response.status(),200);
      return response.json();
    };
    const [scene, travel] = await Promise.all([get('field-scene.json'),get('travel.json')]);
    assert.equal(scene.aoi,aoi);
    assert.equal(scene.instances.length,70);
    for (const id of ids) assert.equal(scene.instances.filter(row => row.entity === id).length,10,id);
    for (const entry of scene.instances) {
      assert.ok(entry.x >= 0 && entry.x <= 10240 && entry.z >= 0 && entry.z <= 10240);
      if (!entry.route) continue;
      const source = travel.features.find(row => row.sourceId === entry.route.source_id);
      assert.equal(source.kind,entry.entity === ids[0] ? 'road' : 'trail');
      assert.ok(source.parts.some(part => {
        const unique = part.filter(([x,z],i) => !i || x !== part[i-1][0] || z !== part[i-1][1]);
        return JSON.stringify(unique) === JSON.stringify(entry.route.points);
      }));
      const route = fieldRoute({...entry.route,phase:0});
      const forward = sampleFieldRoute(route, 1);
      const reverse = sampleFieldRoute(route, 2 * route.length / route.speed - 1);
      assert.ok(Math.hypot(forward.x - reverse.x, forward.z - reverse.z) < 1e-6);
      assert.ok(Math.abs((reverse.heading_deg - forward.heading_deg + 360) % 360 - 180) < 1e-6);
    }
    await page.waitForFunction(({aoi,ids}) => {
      const app = window.tilepipe;
      if (app?.tile?.tile_id !== aoi || app.coverage !== 'settled') return false;
      const meshes = app.rendererResources().entityGroup.children;
      return ids.every(id => meshes.some(mesh => mesh.name === id && mesh.count === 10));
    },{aoi,ids},{timeout:60000});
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
    console.log(aoi + ' rendered seven meshes with ten instances each. Trucks and quadrotors moved.');
  }
  assert.deepEqual(errors,[]);
} finally {
  await browser.close();
}
