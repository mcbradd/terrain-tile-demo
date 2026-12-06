import assert from 'node:assert/strict';
import {launchStableBrowser} from './stable_browser.mjs';
import {truckRoute, sampleTruckRoute} from '../../viewer/src/truck-routes.js';
import {surveyPlans,surveyPose} from '../../viewer/src/survey-routes.js';

const [target] = process.argv.slice(2);
if (!target) throw new Error('Usage: node tools/release/smoke_asset_scale.mjs <site-base-url>');
const base = new URL(target.endsWith('/') ? target : target + '/');
const profiles = [
  {name:'desktop',viewport:{width:1440,height:900},profile:'workstation',next:'mobile_ar'},
  {name:'compact',viewport:{width:390,height:844},profile:'mobile_ar',next:'integrated_laptop',hasTouch:true},
];
const aois = ['anza_borrego_01','st_helens_01'];
const minimumSceneAssets = [
  'ent_vehicle_wheeled_a','ent_uas_quad_a','ent_mast_comms_a','ent_generator_portable_a','ent_tank_water_a',
];
const profileLod = {workstation:0,integrated_laptop:1,mobile_ar:2};
const expectedTriangles = Object.fromEntries(await Promise.all(minimumSceneAssets.map(async id => {
  const response = await fetch(new URL(`data/entities/${id}/entity.json`,base));
  assert.ok(response.ok,`Missing descriptor for ${id}`);
  const descriptor = await response.json();
  return [id,Object.fromEntries(descriptor.lods.map(lod => [lod.n,lod.tris]))];
})));

async function waitForTerrain(page,aoi,profile) {
  await page.waitForFunction(({aoi,profile}) => {
    const app = window.tilepipe;
    const state = app?.workbench?.getState();
    return state?.contextRequest.status === 'ready' && state.renderedContext?.coverage === 'settled' &&
      state.renderedContext.aoi === aoi && state.renderedContext.contentProfile === profile &&
      state.renderedContext.activeSurfaceId === app.frameSurface?.id;
  },{aoi,profile},{timeout:60000});
}

async function readTransforms(page) {
  return page.evaluate(() => {
    const app = window.tilepipe;
    const {entityGroup} = app.rendererResources();
    const entries = Object.groupBy(app.scene.instances, entry => entry.entity);
    const meshes = entityGroup.children.filter(mesh => mesh.isInstancedMesh && mesh.name.startsWith('ent_') && mesh.visible);
    const entities = Object.fromEntries(meshes.map(mesh => {
      const {array,count} = mesh.instanceMatrix;
      return [mesh.name,Array.from({length:count},(_,index) => {
        const offset = index * 16;
        const entry = entries[mesh.name]?.[index];
        return {
          scale:[0,4,8].map(column => Math.hypot(...array.slice(offset+column,offset+column+3))),
          origin:[...array.slice(offset+12,offset+15)],
          anchor:entry?.field_anchor ?? null,
          span:entry?.span_m ?? null,
          limit:entry?.field_scale_limit ?? null,
          motion:entry?.route?.driving || entry?.route?.survey ? entry.route : null,
        };
      })];
    }));
    const triangles = Object.fromEntries(meshes.map(({name,geometry}) =>
      [name,(geometry.index?.count ?? geometry.attributes.position.count) / 3]));
    return {tableScale:app.tile.table.scale,half:app.tile.extent_m / 2,entities,triangles};
  });
}

function verifyLod(snapshot, profile) {
  const lod = profileLod[profile];
  for (const id of minimumSceneAssets) {
    assert.equal(snapshot.triangles[id],expectedTriangles[id][lod],`${id} uses LOD ${lod} in ${profile}`);
  }
}

function motionPlans(snapshot,multiplier) {
  const specs = Object.values(snapshot.entities).flat().map(row => row.motion).filter(Boolean);
  const trucks = specs.filter(spec => spec.driving).map(spec => ({spec,route:truckRoute(spec,multiplier)}));
  const plans = new Map(trucks.map(({spec,route}) => [spec,{
    period:route.period, pose:seconds => sampleTruckRoute(route,seconds),
  }]));
  for (const spec of specs.filter(spec => spec.survey)) {
    const plan = surveyPlans(spec,multiplier);
    const state = {};
    plans.set(spec,{period:plan.normal.period + (plan.charge?.period ?? 0),
      pose:seconds => surveyPose(plan,state,seconds,trucks,spec.phase)});
  }
  return plans;
}

function verifyMotionPose(row, snapshot, plan, id) {
  const [x,z] = [row.origin[0],row.origin[2]].map(value => value * snapshot.tableScale + snapshot.half);
  const scale = row.scale[0] * snapshot.tableScale;
  // Reduced motion uses a clear starting point, selected in half-second increments.
  for (let seconds = 0; seconds <= 8 * plan.period; seconds += 0.5) {
    const pose = plan.pose(seconds);
    if (Math.hypot(x - pose.x,z - pose.z) < 0.01 && Math.abs(scale - pose.displayScale) < 1e-4) return;
  }
  assert.fail(id + ' should start at a clear pose on its scaled route');
}

function verifyTransforms(snapshot,multiplier) {
  assert.equal(snapshot.tableScale,8000);
  for (const id of minimumSceneAssets) assert.ok(snapshot.entities[id]?.length,`Missing visible instance mesh ${id}`);
  const plans = motionPlans(snapshot,multiplier);
  for (const [id,instances] of Object.entries(snapshot.entities)) {
    for (const row of instances) {
      const {scale,origin,span,limit,motion} = row;
      assert.ok(origin.every(Number.isFinite),`${id} instance origin is finite`);
      if (motion) {
        verifyMotionPose(row,snapshot,plans.get(motion),id);
        continue;
      }
      const expected = Math.min(multiplier,limit ?? Infinity);
      for (const axis of span ? scale.slice(1) : scale) {
        const actual = axis*snapshot.tableScale;
        assert.ok(Math.abs(actual-expected)<1e-4,`${id} axis scale ${actual} should equal ${expected}×`);
      }
    }
  }
}

function verifyPlacement(before,after,beforeScale,afterScale) {
  for (const [id,rows] of Object.entries(after.entities)) {
    for (const [i,row] of rows.entries()) {
      const initial = before.entities[id][i];
      const multiplier = Math.min(afterScale,row.limit ?? Infinity);
      if (row.motion) continue;
      if (!row.anchor) {
        assert.deepEqual(row.origin,initial.origin,id);
        continue;
      }
      for (const [axis,k] of [[0,0],[2,1]]) {
        const pivot = (row.anchor[k] - after.half) / after.tableScale;
        const expected = pivot + (initial.origin[axis] - pivot) * multiplier / Math.min(beforeScale,row.limit ?? Infinity);
        assert.ok(Math.abs(row.origin[axis]-expected) < 1e-7,`${id} should scale around its station anchor`);
      }
    }
  }
}

async function openControls(page) {
  const scale = page.getByLabel('Asset display scale',{exact:true});
  if (!await scale.isVisible()) await page.getByRole('button',{name:'Show features',exact:true}).click();
  await scale.waitFor({state:'visible'});
  return scale;
}

async function waitForMultiplier(page,multiplier) {
  await page.waitForFunction(({multiplier, required}) => {
    const app = window.tilepipe;
    const groups = app?.rendererResources().entityGroup.children ?? [];
    return required.every(id => {
      const entry = app.scene.instances.find(entry => entry.entity === id);
      if (entry?.route?.driving || entry?.route?.survey) return app.assetScale === multiplier;
      const limit = entry?.field_scale_limit ?? Infinity;
      return groups.some(mesh => mesh.name === id && mesh.visible &&
        Math.abs(Math.hypot(...mesh.instanceMatrix.array.slice(0,3))*app.tile.table.scale-Math.min(multiplier,limit))<1e-4);
    });
  },{multiplier, required:minimumSceneAssets});
}

const browser = await launchStableBrowser('chrome',{software:true,warp:process.platform === 'win32'});
try {
  for (const {name,viewport,profile,next,hasTouch} of profiles) {
    for (const aoi of aois) {
      const page = await browser.newPage({viewport,hasTouch,deviceScaleFactor:1,reducedMotion:'reduce'});
      try {
        const url = new URL(base);
        url.search = new URLSearchParams({aoi,profile}).toString();
        assert.ok((await page.goto(url.href)).ok());
        await waitForTerrain(page,aoi,profile);
        const scale = await openControls(page);
        assert.equal(await scale.inputValue(),'40');
        assert.deepEqual(await scale.locator('option').evaluateAll(options => options.map(option => option.value)),['1','20','40','80']);
        await waitForMultiplier(page,40);
        const baseline = await readTransforms(page);
        verifyTransforms(baseline,40);
        verifyLod(baseline,profile);
        for (const multiplier of [80,20,1,40]) {
          await scale.selectOption(String(multiplier));
          await waitForMultiplier(page,multiplier);
          const current = await readTransforms(page);
          verifyTransforms(current,multiplier);
          verifyPlacement(baseline,current,40,multiplier);
        }
        await scale.selectOption('20');
        await waitForMultiplier(page,20);
        await page.getByLabel('Content budget',{exact:true}).selectOption(next);
        await waitForTerrain(page,aoi,next);
        await waitForMultiplier(page,20);
        const switched = await readTransforms(page);
        verifyTransforms(switched,20);
        verifyLod(switched,next);
        const switchedScale = await openControls(page);
        assert.equal(await switchedScale.inputValue(),'20');
        await switchedScale.selectOption('1');
        await waitForMultiplier(page,1);
        const physical = await readTransforms(page);
        verifyTransforms(physical,1);
        verifyPlacement(switched,physical,20,1);
        await switchedScale.selectOption('40');
        await waitForMultiplier(page,40);
        verifyTransforms(await readTransforms(page),40);
        console.log(`PASS ${name} ${aoi}: ${profile}→${next}, ${Object.keys(switched.entities).length} instance groups`);
      } finally {
        await page.close();
      }
    }
  }
} finally {
  await browser.close();
}

