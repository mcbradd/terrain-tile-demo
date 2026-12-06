import assert from 'node:assert/strict';
import {chromium} from 'playwright';

const base = process.argv[2] ?? 'http://127.0.0.1:8000/';
const browser = await chromium.launch({args:['--enable-unsafe-swiftshader']});
try {
  const page = await browser.newPage({viewport:{width:1280,height:900},reducedMotion:'reduce'});
  await page.goto(base);
  await page.waitForFunction(() => window.tilepipe?.coverage === 'settled' && window.tilepipe.rise === 1,
    null,{timeout:60000});
  const canvas = page.locator('canvas.wb-terrain');
  await canvas.focus();
  const initial = await page.evaluate(() => {
    const {camera,controls,cpu,hud,tile,exaggeration} = window.tilepipe;
    const grid = cpu.height;
    let peak = 0;
    for (let i = 2; i < grid.data.length; i += 2) {
      if (256*grid.data[i] + grid.data[i+1] > 256*grid.data[peak] + grid.data[peak+1]) peak = i;
    }
    const cell = grid.cellM ?? tile.cell_m;
    const x = (peak/2 % grid.width + 0.5)*cell;
    const z = (Math.floor(peak/2/grid.width) + 0.5)*cell;
    const altitude = (hud.heightAt(grid,tile,x,z)-tile.height.min)*exaggeration/tile.table.scale + 0.01;
    const half = tile.extent_m/2;
    controls.target.set((x-half)/tile.table.scale,altitude-0.5,(z-half)/tile.table.scale);
    camera.position.copy(controls.target);
    camera.position.y += 1.2;
    controls.minPolarAngle = 0.003;
    controls.maxPolarAngle = 0.006;
    controls.update();
    return camera.position.y;
  });
  for (let i = 0; i < 18; i++) await canvas.press('+');
  const result = await page.evaluate(() => {
    const {camera,cpu,hud,tile,exaggeration,workbench} = window.tilepipe;
    const half = tile.extent_m/2;
    const x = camera.position.x*tile.table.scale + half;
    const z = camera.position.z*tile.table.scale + half;
    const terrain = (hud.heightAt(cpu.height,tile,x,z)-tile.height.min)*exaggeration/tile.table.scale + 0.01;
    return {y:camera.position.y,terrain,selected:workbench.getState().selectedItem};
  });
  assert.equal(result.selected,null);
  assert.ok(result.y < initial - 0.1,'zoom still moves the camera toward the terrain');
  assert.ok(result.y > result.terrain,`camera height ${result.y} crossed terrain height ${result.terrain}`);
  console.log('PASS repeated keyboard zoom stops above terrain with no selection');
} finally {
  await browser.close();
}
