import assert from 'node:assert/strict';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { captureUnityCanvas, selectUnityFrame } from './presentation.mjs';

const terrainCamera = {
  position: { x: -.24, y: 1.24, z: -1.85 }, target: { x: .12, y: .09, z: 0 },
  verticalFov: 48, near: .02, far: 80,
};
const viewport = { width: 1920, height: 1080 };
const camerasAgree = (actual, expected) => {
  for (const [key, value] of Object.entries(expected)) {
    if (typeof value === 'object') camerasAgree(actual[key], value);
    else assert(Math.abs(actual[key] - value) < .00001, `matched camera ${key}`);
  }
};
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
async function capture(element, out, file, presented) {
  const options={path:join(out,file)};
  const {pixels,proof} = presented ? await captureUnityCanvas(element.page(),presented,options) :
    {pixels:await element.screenshot(options)};
  // PNG dimensions are integer device pixels. Element bounds can be fractional CSS pixels.
  return { file, sha256: hash(pixels), bytes: pixels.length, width: pixels.readUInt32BE(16), height: pixels.readUInt32BE(20),
    ...(proof && {presented:proof}) };
}

export async function matchedViews(browser, unity, base, input, out) {
  const web = await browser.newPage({ viewport, deviceScaleFactor: 1 });
  const unityCanvas = unity.locator('#unity');
  const observations = [];
  try {
    for (const place of input.aois) {
      await selectUnityFrame(unity, 'SelectAoi', place.id, {aoi:place.id});
      await selectUnityFrame(unity, 'SelectComparison', 'terrain', {aoi:place.id,view:'terrain'});
      assert.equal(await unity.locator('html').getAttribute('data-unity-grid'), place.grid_sha256);
      const observed = JSON.parse(await unity.locator('html').getAttribute('data-unity-camera'));
      camerasAgree(observed, terrainCamera);

      const address = new URL(base);
      address.searchParams.set('aoi', place.id);
      address.searchParams.set('profile', input.profile);
      await web.goto(address.href);
      await web.waitForFunction(aoi => window.tilepipe?.coverage === 'settled' && window.tilepipe.tile.tile_id === aoi,
        place.id, { timeout: 60000 });
      assert.equal(await web.evaluate(() => window.tilepipe.tile.terrain_geometry.grid_sha256), place.grid_sha256);
      await web.evaluate(cameraReference => {
        const { camera, controls, workbench, setBenchmarkHero } = window.tilepipe;
        const { position, target, verticalFov, near, far } = cameraReference;
        const dispatch = workbench.dispatch;
        dispatch({ type: 'display/preview', value: 'flat-opaque' });
        for (const overlay of ['contours', 'grid', 'entities', 'scatter', 'streams', 'state'])
          dispatch({ type: 'overlay/change', overlay, value: overlay === 'contours' });
        setBenchmarkHero(null);
        camera.position.set(position.x, position.y, position.z);
        controls.target.set(target.x, target.y, target.z);
        Object.assign(camera, { fov: verticalFov, near, far });
        camera.updateProjectionMatrix();
        controls.update();
      }, terrainCamera);

      for (const material of ['terrain', 'class']) {
        const frame = await selectUnityFrame(unity,'SelectMaterial',material,{aoi:place.id,material,view:'terrain',grid:place.grid_sha256});
        const browserPose = await web.evaluate(async mode => {
          const { camera, controls, workbench } = window.tilepipe;
          workbench.dispatch({ type: 'base-map/change', value: mode });
          await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
          return { position: camera.position.toArray(), target: controls.target.toArray(),
            verticalFov: camera.fov, near: camera.near, far: camera.far };
        }, material === 'class' ? 'surface' : 'terrain');
        // Three's Vector3 may serialize as an array in the viewer version.
        for (const key of ['position', 'target']) {
          if (Array.isArray(browserPose[key])) {
            const [x, y, z] = browserPose[key];
            browserPose[key] = { x, y, z };
          }
        }
        camerasAgree(browserPose, terrainCamera);
        const prefix = `${place.id}-${material}`;
        observations.push({
          aoi: place.id, material, gridSha256: place.grid_sha256, camera: observed, browserCamera: browserPose,
          unity: await capture(unityCanvas, out, `${prefix}-unity.png`, frame),
          browser: await capture(web.locator('#view'), out, `${prefix}-browser.png`),
        });
      }
    }
    const frame = await selectUnityFrame(unity, 'SelectComparison', 'studio', {view:'studio'});
    const camera = JSON.parse(await unity.locator('html').getAttribute('data-unity-camera'));
    assert.equal(camera.verticalFov, 37);
    await web.getByRole('button', { name: 'Assets', exact: true }).click();
    await web.getByRole('button', { name: /inspect.*generator/i }).first().click();
    const studio = web.locator('.wb-studio-canvas[data-lod="0"]');
    await studio.waitFor();
    const basePath = new URL('data/entities/ent_generator_portable_a/', base);
    const browserHero = await web.request.get(new URL('ent_generator_portable_a_LOD0.glb', basePath).href);
    assert.equal(browserHero.status(), 200);
    assert.equal(hash(await browserHero.body()), input.hero.sha256);
    return {
      contract: 'terrain-and-studio-matched-views-v2',
      terrain: observations,
      studio: { glbSha256: input.hero.sha256, camera, browserPreset: { azimuth: .68, elevation: .32, verticalFov: 37 },
        unity: await capture(unityCanvas, out, 'generator-studio-unity.png', frame),
        browser: await capture(studio, out, 'generator-studio-browser.png') },
    };
  } finally {
    await web.close();
  }
}
