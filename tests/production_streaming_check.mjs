import assert from 'node:assert/strict';
import {launchBrowser} from './verification_browser.mjs';

const base = new URL(process.argv[2] ?? 'http://127.0.0.1:8293/');
const browser = await launchBrowser(process.env.EXPERIENCE_BROWSER ?? 'chromium',{software:true});
if (!browser) throw new Error('Required Chromium browser unavailable');
let release;
try {
  const config = await fetch(new URL('config.json',base)).then(response => response.json());
  const canonical = /\/terrain_c[0-3]_[0-3]_lod[0-4]\.glb$/;
  const page = await browser.newPage({viewport:{width:1366,height:768}});
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  let highwater = 0;
  let running = 0;
  let calls = new Map();
  let blocked = 'c0_0';
  let hold = new Promise(resolve => {release = resolve;});
  await page.route(canonical, async route => {
    const path = new URL(route.request().url()).pathname;
    calls.set(path,(calls.get(path) ?? 0)+1);
    running += 1;
    highwater = Math.max(highwater,running);
    try {
      await hold;
      if (blocked && path.includes('terrain_' + blocked + '_')) await route.fulfill({status:503,body:'Fixture outage'});
      else await route.continue();
    } finally {running -= 1;}
  });

  const aoi = config.aoi;
  await page.goto(new URL('?aoi=' + aoi + '&profile=mobile_ar',base).href);
  await page.waitForFunction(() => window.tilepipe?.firstSurfaceFrame?.coverage === 'refining');
  const first = await page.evaluate(() => {
    const v = window.tilepipe;
    const frame = v.firstSurfaceFrame;
    const resources = performance.getEntriesByType('resource').filter(entry => entry.responseEnd <= frame.time);
    return {frame, requests:resources.map(entry => entry.name), surface:v.committedSurface,
      bytes:resources.reduce((sum, entry) => sum + entry.transferSize, 0) +
        performance.getEntriesByType('navigation')[0].transferSize};
  });
  assert.equal(first.surface.chunks.length,16);
  assert.equal(first.frame.id,first.surface.active_surface_id);
  assert.ok(first.bytes > 0 && first.bytes <= 4*1024*1024, 'first-frame bytes: ' + first.bytes);
  for (const name of first.requests) {
    assert.equal(/terrain_c\d_\d_lod|terrain_height|\/entities\//.test(name),false,name);
  }
  await page.getByText('Overview terrain',{exact:true}).waitFor();
  release();
  release = null;
  await page.getByText('Streaming coverage',{exact:true}).click();
  await page.getByRole('button',{name:'Retry c0_0',exact:true}).waitFor();
  const details = page.locator('details').filter({has:page.getByText('Streaming coverage',{exact:true})});
  await details.getByText(/completed same-origin terrain transfers observed/).waitFor();
  await details.getByText(/content texture estimate at commit/).waitFor();
  await details.getByText(/nominal overview bound/).waitFor();
  assert.equal([...calls].find(([path]) => path.includes('terrain_c0_0_'))[1],3);
  assert.ok(highwater <= 4);
  assert.equal(await page.evaluate(() => window.tilepipe.activeSurfaceId),first.frame.id);
  blocked = null;
  await page.getByRole('button',{name:'Retry c0_0',exact:true}).click();
  await page.waitForFunction(() => window.tilepipe?.frameSurface?.coverage === 'settled');
  await details.getByText(/nominal selected surface bound/).waitFor();
  const fine = await page.evaluate(() => ({
    surface:window.tilepipe.committedSurface,visible:window.tilepipe.frameSurface,
    profile:window.tilepipe.profile,triangles:window.tilepipe.sceneInfo.triangles,
    expected:window.tilepipe.tile.profiles[window.tilepipe.profile].terrain_tris,
  }));
  assert.equal(fine.profile,'mobile_ar');
  assert.ok(fine.triangles >= fine.expected);
  assert.equal(fine.visible.id,fine.surface.active_surface_id);
  assert.notEqual(fine.visible.id,first.frame.id);
  assert.ok(highwater <= 4);

  const frames = await page.evaluate(() => new Promise(resolve => {
    const viewer = window.tilepipe;
    const samples = [];
    let starts = 0;
    viewer.resourceCapture = {
      beginFrame(handles) {if (handles.terrainGroup?.children.length && Object.isFrozen(handles)) starts += 1;},
      endFrame(handles,profile) {
        return {starts,active:handles.committedSurface.active_surface_id,viewportTarget:handles.sceneTarget.width,
          encoded:profile.encodedProfileBytes,terrainSamples:profile.terrainSamples};
      },
    };
    const stop = viewer.observeFrames(sample => {
      samples.push(sample);
      if (samples.length === 3) {stop(); viewer.resourceCapture = null; resolve(samples);}
    });
  }));
  assert.ok(frames.every(frame => frame.activeSurfaceId === fine.surface.active_surface_id &&
    frame.context.generation === fine.surface.generation && frame.cpuSubmissionMs >= 0 &&
    frame.whole.calls > frame.scene.calls && frame.effective.display === 'flat-opaque'));
  assert.ok(frames[1].timestampMs > frames[0].timestampMs);
  for (const [index,frame] of frames.entries()) {
    assert.equal(frame.resources.starts,index+1);
    assert.equal(frame.resources.active,frame.activeSurfaceId);
    assert.equal(frame.resources.viewportTarget,frame.drawingBuffer.width);
    assert.equal(frame.viewport.width,1366);
    assert.ok(frame.resources.encoded > 0);
    assert.equal(frame.resources.terrainSamples,2);
  }

  await page.getByRole('checkbox',{name:'Replay marker',exact:true}).check();
  await page.getByText('Synthetic demo: smooth movement between recorded fixes. Choose 60x for a faster tour.',{exact:true}).waitFor();
  await page.getByRole('checkbox',{name:'Replay marker'}).check();
  await page.getByRole('radio',{name:'Surface'}).check();
  await page.getByRole('checkbox',{name:'Streams'}).check();
  await page.getByRole('checkbox',{name:'Scatter'}).check();
  await page.waitForFunction(async () => (await window.tilepipe.scatterReady) && (await window.tilepipe.layersReady));
  const replayAndHero = await page.evaluate(() => new Promise(resolve => {
    const viewer = window.tilepipe;
    const hero = 'ent_generator_portable_a';
    const accepted = viewer.setBenchmarkHero(hero);
    const stop = viewer.observeFrames(sample => {stop(); viewer.setBenchmarkHero(null); resolve({accepted,sample});});
  }));
  assert.equal(replayAndHero.accepted,true);
  assert.equal(replayAndHero.sample.effective.overlays.state,true);
  assert.equal(replayAndHero.sample.effective.baseMap,'surface');
  for (const overlay of ['streams','scatter','contours','grid']) {
    assert.equal(replayAndHero.sample.effective.overlays[overlay],true,overlay);
  }
  assert.equal(replayAndHero.sample.entities.length,1);
  assert.equal(replayAndHero.sample.entities[0].id,'ent_generator_portable_a');
  assert.equal(replayAndHero.sample.entities[0].count,1);

  const other = Object.keys(config.aois).find(id => id !== aoi);
  hold = new Promise(resolve => {release = resolve;});
  await page.getByLabel('Place',{exact:true}).selectOption(other);
  await page.waitForFunction(id => window.tilepipe?.committedSurface?.aoi === id &&
    window.tilepipe?.frameSurface?.coverage === 'refining',other);
  await page.getByLabel('Place',{exact:true}).selectOption(aoi);
  release();
  release = null;
  await page.waitForFunction(id => window.tilepipe?.committedSurface?.aoi === id &&
    window.tilepipe?.frameSurface?.coverage === 'settled',aoi);
  assert.equal((await page.evaluate(() => window.tilepipe.workbench.getState().renderedContext)).aoi,aoi);
  assert.deepEqual(errors,[]);
  console.log('PASS coarse first frame ' + first.bytes + ' bytes, canonical chunk concurrency, recovery and supersession');
} finally {
  release?.();
  await browser.close();
}
