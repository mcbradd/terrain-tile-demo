import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdir, readFile, writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {build} from 'esbuild';
import {launchBrowser} from './verification_browser.mjs';
import {TRAVEL_MASK_SIZE} from '../viewer/src/travel_render.js';
import {textureResidency} from '../tools/capture/performance/resources.mjs';

const [url, directory] = process.argv.slice(2);
assert.ok(url && directory, 'Usage: node tests/map_context_browser.mjs <site base URL ending in /> <evidence directory>');
const base = new URL(url);
assert.ok(base.pathname.endsWith('/'), 'Site base URL must end in /');
await mkdir(directory, {recursive: true});
const profiles = ['mobile_ar', 'integrated_laptop', 'workstation'];
const areas = ['anza_borrego_01', 'st_helens_01'];
// UTM positions of public-source vertices expressed in metres east and south
// of the corresponding tile origin. These are independent of travel.json.
const travelCheckpoints = {
  anza_borrego_01: {road:[[8518.3,7703.7],[7844,7708.5]], trail:[[5604.9,5840.9],[5072.1,5249.6]]},
  st_helens_01: {road:[[8576.3,664.9],[8468.2,410.8]], trail:[[5465,6843.5],[5254.9,8826.5]]},
};
const budgets = Object.fromEntries(await Promise.all(profiles.map(async profile => {
  const config = await readFile(new URL('../profiles/' + profile + '.toml', import.meta.url), 'utf8');
  const limits = Object.fromEntries([...config.matchAll(/^(draw_calls_max|texture_bytes_max|web_payload_bytes_max) = (\d+)/gm)]
    .map(([,key,value]) => [key, Number(value)]));
  assert.equal(Object.keys(limits).length, 3, profile);
  return [profile, limits];
})));
const mapPath = /\/data\/(anza_borrego_01|st_helens_01)\/(imagery\.jpg|travel\.json)$/;
const detailPath = /\/terrain_c[0-3]_[0-3]_lod[0-4]\.glb$/;
const browser = await launchBrowser(process.env.EXPERIENCE_BROWSER ?? 'chromium', {software: true});
assert.ok(browser, 'Chromium is required');
const evidence = {base: base.href, matrix: [], failures: null, switching: null};
const {outputFiles} = await build({
  entryPoints: [fileURLToPath(new URL('../viewer/src/resource_inventory.js', import.meta.url))],
  write:false, bundle:true, format:'iife', globalName:'mapProbe',
  footer:{js:'globalThis.createMapProbeInventory = mapProbe.createResourceInventory;'},
});
const inventoryScript = outputFiles[0].text;
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

const byRadio = (page, name) => page.getByRole('radio', {name, exact: true});
const byToggle = (page, name) => page.getByRole('checkbox', {name, exact: true});
const terrain = page => byRadio(page, 'Terrain');
const photo = page => byRadio(page, 'Satellite / aerial');
const travel = page => byToggle(page, 'Travel routes');
const imageryStatus = page => page.locator('#workbench-imagery-status');
const travelStatus = page => page.locator('#workbench-travel-status');

function newPage(options) {
  return browser.newPage({viewport: {width: 1366, height: 850}, reducedMotion: 'reduce', ...options});
}
function monitor(page) {
  const requests = [], errors = [], pageErrors = [];
  page.on('request', request => requests.push(request.url()));
  page.on('pageerror', error => pageErrors.push(error.message));
  page.on('console', message => {
    if (message.type() === 'error') errors.push({text: message.text(), url: message.location().url});
  });
  return {requests, errors, pageErrors};
}
async function waitContext(page, aoi, profile, coverage) {
  await page.waitForFunction(({aoi, profile, coverage}) => {
    const v = window.tilepipe;
    return v?.tile?.tile_id === aoi && v.profile === profile && v.frameSurface?.coverage === coverage;
  }, {aoi, profile, coverage}, {timeout: 90000});
}
async function setFeatures(page, expanded) {
  const toggle = page.locator('[data-feature-toggle]');
  const panel = page.getByRole('complementary', {name:'Features', exact:true});
  await toggle.waitFor();
  if (await panel.isVisible() !== expanded) await toggle.click();
  await panel.waitFor({state:expanded ? 'visible' : 'hidden'});
  assert.equal(await toggle.getAttribute('aria-expanded'), String(expanded));
  assert.equal(await toggle.textContent(), expanded ? 'Hide features' : 'Show features');
}

async function open(page, aoi, profile, coverage = 'settled') {
  await page.goto(new URL('?aoi=' + aoi + '&profile=' + profile, base).href);
  await waitContext(page, aoi, profile, coverage);
  await setFeatures(page, true);
}
async function ready(page) {
  await imageryStatus(page).filter({hasText: 'Aerial photography'}).waitFor({timeout: 30000});
  await travelStatus(page).filter({hasText: 'No rail features'}).waitFor({timeout: 30000});
}
async function renderedFrame(page) {
  if (!await page.evaluate(() => Boolean(globalThis.createMapProbeInventory))) {
    await page.evaluate(inventoryScript);
  }
  const frame = await page.evaluate(() => new Promise(resolve => {
    const v = window.tilepipe;
    const inventory = globalThis.mapProbeInventory ??= globalThis.createMapProbeInventory();
    v.resourceCapture = inventory;
    const stop = v.observeFrames(frame => {
      stop();
      v.resourceCapture = null;
      const handles = v.rendererResources();
      const u = handles.terrainGroup.children[0].material.uniforms;
      const {passes, textures, terrainSamples, encodedProfileBytes, status, errors} = frame.resources;
      const contentDraws = passes.filter(pass => pass.scope !== 'overhead').reduce((sum, pass) => sum + pass.draws, 0);
      resolve({effective:frame.effective, scene:frame.scene, whole:frame.whole, camera:frame.camera, resources:{
        status, errors, passes, textures, contentDraws, samples:terrainSamples, encodedBytes:encodedProfileBytes,
        imagery:Boolean(u.u_imagery?.value), imagerySize:u.u_imagery?.value?.image.width,
        samplerSettings:u.u_imagery?.value && [u.u_imagery.value.colorSpace, u.u_imagery.value.flipY, u.u_imagery.value.generateMipmaps],
        streams:u.u_showStreams?.value ?? 0, route:u.u_showRoute?.value ?? 0, travel:u.u_showTravel?.value ?? 0,
        streamBytes:u.u_layers?.value?.image.data.length,
        travelBytes:u.u_travelMask?.value?.image.data.length, replayVisible:handles.replayMarker.visible,
      }});
    });
  }));
  const {resources} = frame;
  const bytes = rows => rows.reduce((sum, row) => sum + textureResidency(row), 0);
  resources.terrainBytes = bytes(resources.textures.filter(row => row.scope === 'terrain'));
  resources.contentTextureBytes = bytes(resources.textures.filter(row => row.scope !== 'overhead'));
  return frame;
}

async function registration(page, trueImage, points) {
  return page.evaluate(async ({encoded, points}) => {
    const v = window.tilepipe;
    const bytes = Uint8Array.from(atob(encoded), char => char.charCodeAt(0));
    const bitmap = await createImageBitmap(new Blob([bytes], {type:'image/jpeg'}));
    const source = document.createElement('canvas');
    source.width = bitmap.width;
    source.height = bitmap.height;
    const ctx = source.getContext('2d');
    ctx.drawImage(bitmap, 0, 0);
    bitmap.close();
    const photo = ctx.getImageData(0, 0, source.width, source.height);
    const {renderer, scene, sceneTarget, terrainGroup} = v.rendererResources();
    // A ready resource may still be blending into the terrain. Wait after
    // decoding the reference image so the sampled frame uses the final shader.
    await new Promise((resolve, reject) => {
      let stableFrames = 0;
      const deadline = performance.now() + 15000;
      function check(now) {
        const uniforms = terrainGroup.children[0]?.material.uniforms;
        const stable = uniforms?.u_imagery?.value && uniforms.u_travelMask?.value && !uniforms.u_mapWeights;
        stableFrames = stable ? stableFrames + 1 : 0;
        if (stableFrames >= 2) resolve();
        else if (now >= deadline) reject(new Error('Imagery dissolve did not settle'));
        else requestAnimationFrame(check);
      }
      requestAnimationFrame(check);
    });
    const u = terrainGroup.children[0].material.uniforms;
    const camera = v.camera.clone();
    const side = 448;
    const half = v.tile.extent_m / v.tile.table.scale / 2;
    const projectionHalf = 1.05 * half;
    camera.position.set(0, 8, 0);
    camera.up.set(0, 0, -1);
    camera.lookAt(0, 0, 0);
    camera.updateMatrixWorld(true);
    // A top-down orthographic view makes the expected image positions independent
    // of hill height, visible mesh LOD and the production camera fit algorithm.
    camera.projectionMatrix.makeOrthographic(-projectionHalf, projectionHalf, projectionHalf, -projectionHalf, 0.01, 20);
    camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert();
    const target = new sceneTarget.constructor(side, side);
    const previous = renderer.getRenderTarget();
    const pixels = new Uint8Array(side * side * 4);
    const travelPixels = new Uint8Array(pixels.length);
    const lighting = {u_kDim: 1, u_aoFloor: 1, u_shadeBase: 1, u_shadeGain: 0, u_shadeMax: 1,
      u_alphaMinor: 0, u_alphaIndex: 0, u_alphaGrid: 0, u_radarEnabled: 0, u_slopeClasses: 0,
      u_showTravel: 0, u_showStreams: 0, u_showRoute: 0};
    const uniforms = Object.entries(lighting).filter(([key]) => u[key]);
    const values = uniforms.map(([key]) => u[key].value);
    const others = [];
    scene.traverse(node => {
      if (node.isMesh && !terrainGroup.children.includes(node) && node.visible) {
        others.push(node);
        node.visible = false;
      }
    });
    try {
      for (const [key, value] of uniforms) u[key].value = value;
      renderer.setRenderTarget(target);
      renderer.clear();
      renderer.render(scene, camera);
      renderer.readRenderTargetPixels(target, 0, 0, side, side, pixels);
      u.u_showTravel.value = 1;
      renderer.clear();
      renderer.render(scene, camera);
      renderer.readRenderTargetPixels(target, 0, 0, side, side, travelPixels);
    } finally {
      for (const [index, [key]] of uniforms.entries()) u[key].value = values[index];
      for (const node of others) node.visible = true;
      renderer.setRenderTarget(previous);
      target.dispose();
    }
    const linear = n => n < 10.315 ? n / 12.92 : ((n / 255 + .055) / 1.055) ** 2.4 * 255;
    function score(xOffset, flip) {
      let error = 0, samples = 0;
      // Interior asymmetric points span all terrain quadrants. Match small
      // neighborhoods to reduce the effects of reading different pixel grids.
      for (let y = 40; y < side - 42; y += 27) {
        for (let x = 34; x < side - 37; x += 31) {
          for (let c = 0; c < 3; c++) {
            let actual = 0, expected = 0;
            for (let dy = -2; dy <= 2; dy++) {
              for (let dx = -2; dx <= 2; dx++) {
                const row = (1 - ((y + dy + .5) / side - .5) * 1.05) - .5;
                const col = ((x + dx + .5) / side - .5) * 1.05 + .5;
                const ix = Math.floor((col + xOffset) * photo.width);
                const iy = Math.floor((flip ? 1 - row : row) * photo.height);
                actual += pixels[4 * ((y + dy) * side + x + dx) + c];
                expected += linear(photo.data[4 * (iy * photo.width + ix) + c]);
              }
            }
            error += Math.abs(actual - expected) / 25;
            samples += 1;
          }
        }
      }
      return error / samples;
    }
    const extent = v.tile.extent_m;
    const coverage = u.u_travelMask.value.image;
    const travelCheck = Object.fromEntries(Object.entries(points).map(([kind, samples]) => [kind, samples.map(([x,z]) => {
      const renderX = Math.floor(((x / extent - .5) / 1.05 + .5) * side);
      const renderY = Math.floor((.5 - (z / extent - .5) / 1.05) * side);
      const maskX = Math.floor(x * coverage.width / extent);
      const maskY = Math.floor(z * coverage.height / extent);
      let strength = 0, coverageStrength = 0;
      for (let dy = -3; dy <= 3; dy++) {
        for (let dx = -3; dx <= 3; dx++) {
          const index = 4 * ((renderY + dy) * side + renderX + dx);
          for (let c = 0; c < 3; c++) strength = Math.max(strength, Math.abs(pixels[index+c] - travelPixels[index+c]));
          const lane = kind === 'road' ? 0 : 1;
          const maskIndex = 2 * ((maskY+dy) * coverage.width + maskX+dx) + lane;
          coverageStrength = Math.max(coverageStrength, coverage.data[maskIndex]);
        }
      }
      return {strength, coverageStrength};
    })]));
    return {travelCheck, registered: score(0, false), flipped: score(0, true), shifted: score(.05, false),
      glError: renderer.getContext().getError()};
  }, {encoded:trueImage.toString('base64'), points});
}
function assertRegistration(result, name) {
  assert.equal(result.glError, 0, name);
  assert.ok(result.registered < 8, name + ' registration: ' + JSON.stringify(result));
  assert.ok(result.flipped > result.registered + 7, name + ' north/south discrimination: ' + JSON.stringify(result));
  assert.ok(result.shifted > result.registered + 4, name + ' horizontal discrimination: ' + JSON.stringify(result));
  for (const [kind, samples] of Object.entries(result.travelCheck)) {
    // A subtexel stroke need not produce a completely opaque texel.
    assert.ok(samples.some(sample => sample.strength > 10 && sample.coverageStrength >= 220),
      name + ' missing draped ' + kind + ' at source checkpoints: ' + JSON.stringify(samples));
  }
}

async function checkLabels(page, features, mobile) {
  await page.evaluate(() => {
    const v = window.tilepipe;
    v.controls.target.set(0, .12, 0);
    v.camera.position.set(0, 1.13, .08);
    v.camera.lookAt(v.controls.target);
    v.controls.update();
  });
  const labels = page.locator('.wb-travel-label');
  await labels.first().waitFor();
  const boxes = await page.evaluate(() => {
    const rect = window.tilepipe.workbench.getMapLabelViewport();
    const box = node => {
      const {left, top, right, bottom} = node.getBoundingClientRect();
      return {left, top, right, bottom, name: node.textContent, ink: node.style.getPropertyValue('--travel-ink')};
    };
    return {rect, labels: [...document.querySelectorAll('.wb-travel-label')].map(box)};
  });
  assert.ok(boxes.labels.length <= (mobile ? 5 : 10));
  for (const [index, label] of boxes.labels.entries()) {
    assert.ok(features.some(row => row.name === label.name && row.labelAnchor && ['road','trail'].includes(row.kind)), label.name);
    assert.ok(label.ink, label.name + ' class');
    const {left, top, width, height} = boxes.rect;
    assert.ok(label.left >= left && label.right <= left + width && label.top >= top && label.bottom <= top + height, JSON.stringify(label));
    assert.ok(boxes.labels.slice(0, index).every(other => label.right <= other.left || label.left >= other.right ||
      label.top >= other.bottom || label.bottom <= other.top), JSON.stringify(boxes.labels));
  }
  return boxes.labels;
}

async function packaged(aoi) {
  const get = async name => {
    const response = await fetch(new URL('data/' + aoi + '/' + name, base), {redirect:'error'});
    assert.ok(response.ok, name + ' ' + response.status);
    return {body: Buffer.from(await response.arrayBuffer()), type: response.headers.get('content-type')};
  };
  const tile = JSON.parse((await get('tile.json')).body);
  const [photo, travel] = await Promise.all([get('imagery.jpg'), get('travel.json')]);
  assert.match(photo.type, /^image\/jpeg\b/);
  assert.match(travel.type, /^application\/json\b/);
  for (const [name, asset] of [['imagery', photo], ['travel', travel]]) {
    assert.equal(asset.body.length, tile.map_context[name].bytes);
    assert.equal(hash(asset.body), tile.map_context[name].sha256);
  }
  return {tile, photo: photo.body, features: JSON.parse(travel.body).features};
}

async function checkMatrix(aoi, profile, assets) {
  const mobile = profile === 'mobile_ar';
  const page = await newPage(mobile ? {viewport:{width:390,height:844}, hasTouch:true, isMobile:true} : {});
  const network = monitor(page);
  let release;
  const held = new Promise(resolve => {release = resolve;});
  try {
    await page.route(detailPath, async route => {
      await held;
      await route.continue().catch(() => {});
    });
    await open(page, aoi, profile, 'refining');
    assert.equal(network.requests.filter(url => mapPath.test(new URL(url).pathname)).length, 0);
    await photo(page).check();
    await travel(page).check();
    await ready(page);
    const overview = await registration(page, assets.photo, travelCheckpoints[aoi]);
    assertRegistration(overview, aoi + ' ' + profile + ' overview');
    release();
    await waitContext(page, aoi, profile, 'settled');
    await ready(page);
    const refined = await registration(page, assets.photo, travelCheckpoints[aoi]);
    assertRegistration(refined, aoi + ' ' + profile + ' refined');
    await byToggle(page, 'Streams').check();
    await byToggle(page, 'Replay marker').check();
    await page.waitForFunction(() => {
      const v = window.tilepipe;
      const u = v.rendererResources().terrainGroup.children[0].material.uniforms;
      return u.u_showStreams?.value && u.u_showRoute?.value && u.u_showTravel?.value;
    });
    const replay = page.locator('[data-wb-replay]');
    const replayStart = await page.evaluate(() => window.tilepipe.workbench.getState().replayState);
    assert.equal(replayStart.kind, 'synthetic');
    await replay.getByRole('button', {name:'Play', exact:true}).click();
    await page.waitForFunction(start => window.tilepipe.workbench.getState().replayState.clock.timeMs > start,
      replayStart.clock.timeMs);
    await replay.getByRole('button', {name:'Pause', exact:true}).click();
    const replayEnd = await page.evaluate(() => window.tilepipe.workbench.getState().replayState);
    assert.equal(replayEnd.clock.playing, false);
    assert.equal(replayEnd.selected.sourceId, replayStart.selected.sourceId);
    const combined = await renderedFrame(page);
    assert.equal(combined.resources.status, 'current', JSON.stringify(combined.resources.errors));
    assert.equal(combined.effective.baseMap, 'imagery');
    assert.equal(combined.resources.samples, 5);
    assert.equal(combined.resources.imagerySize, 1024);
    assert.deepEqual(combined.resources.samplerSettings, ['srgb', false, false]);
    assert.equal(combined.resources.streamBytes, 4 * assets.tile.layers.overlay.width * assets.tile.layers.overlay.height);
    assert.equal(combined.resources.travelBytes, 2 * TRAVEL_MASK_SIZE ** 2);
    assert.equal(combined.resources.replayVisible, true);
    assert.deepEqual([combined.resources.travel, combined.resources.streams, combined.resources.route], [1, 1, 1]);
    assert.ok(combined.resources.encodedBytes >= assets.tile.map_context.imagery.bytes + assets.tile.map_context.travel.bytes);
    const budget = budgets[profile];
    const mapBytes = assets.tile.map_context.imagery.bytes + assets.tile.map_context.travel.bytes;
    const nominal = assets.tile.profiles[profile];
    const streams = assets.tile.layers.streams.bytes + assets.tile.layers.track.bytes;
    const declaredWire = nominal.web_payload_bytes + mapBytes + streams;
    const declaredTex = nominal.texture_bytes + Math.ceil((combined.resources.streamBytes + combined.resources.travelBytes) * 4 / 3) +
      4 * assets.tile.map_context.imagery.width * assets.tile.map_context.imagery.height +
      (assets.tile.scatter?.mask.bytes ?? 0);
    const budgetFailures = [];
    if (declaredWire > budget.web_payload_bytes_max) {
      budgetFailures.push(aoi + ' ' + profile + ' declared wire bytes ' + declaredWire + ' > ' + budget.web_payload_bytes_max);
    }
    if (declaredTex > budget.texture_bytes_max) {
      budgetFailures.push(aoi + ' ' + profile + ' declared texture bytes ' + declaredTex + ' > ' + budget.texture_bytes_max);
    }
    const {encodedBytes, contentTextureBytes} = combined.resources;
    if (encodedBytes > budget.web_payload_bytes_max) {
      budgetFailures.push(aoi + ' ' + profile + ' rendered wire bytes ' + encodedBytes + ' > ' + budget.web_payload_bytes_max);
    }
    if (contentTextureBytes > budget.texture_bytes_max) {
      budgetFailures.push(aoi + ' ' + profile + ' resident content texture bytes ' + contentTextureBytes + ' > ' + budget.texture_bytes_max);
    }
    assert.ok(combined.resources.contentDraws <= budget.draw_calls_max, JSON.stringify(combined));
    await page.locator('.wb-detail-content').evaluate(content => {content.scrollTop = 0;});
    await page.screenshot({path:resolve(directory, aoi + '-' + profile + '-layers.png')});
    if (mobile) await setFeatures(page, false);
    const labels = await checkLabels(page, assets.features, mobile);
    await page.screenshot({path:resolve(directory, aoi + '-' + profile + '-labels.png')});
    if (mobile) await setFeatures(page, true);
    const imageryAtPose = await renderedFrame(page);
    await byRadio(page, 'Surface').check();
    await page.waitForFunction(() => {
      const u = window.tilepipe.rendererResources().terrainGroup.children[0].material.uniforms;
      return window.tilepipe.scatter.classMaterial && !u.u_imagery && u.u_showTravel?.value;
    });
    const surface = await renderedFrame(page);
    assert.equal(surface.effective.baseMap, 'surface');
    assert.equal(surface.resources.samples, 5);
    assert.deepEqual([surface.resources.travel, surface.resources.streams, surface.resources.route], [1, 1, 1]);
    await travel(page).uncheck();
    await page.locator('.wb-travel-labels').waitFor({state:'detached'});
    const disabled = await renderedFrame(page);
    assert.equal(disabled.resources.travel, 0);
    assert.equal(disabled.resources.contentDraws, surface.resources.contentDraws);
    assert.equal(imageryAtPose.resources.contentDraws, surface.resources.contentDraws);
    assert.deepEqual(surface.whole, disabled.whole);
    assert.deepEqual(imageryAtPose.whole, surface.whole);
    await terrain(page).check();
    const baseline = await renderedFrame(page);
    assert.equal(baseline.effective.baseMap, 'terrain');
    assert.equal(baseline.resources.status, 'current', JSON.stringify(baseline.resources.errors));
    const classMask = ({scope, format, width, height}) => scope === 'terrain' && format === 'r8' &&
      width === assets.tile.scatter.mask.width && height === assets.tile.scatter.mask.height;
    assert.equal(surface.resources.textures.filter(classMask).length, 1, 'Surface mask counted once while sampled');
    assert.equal(baseline.resources.textures.filter(classMask).length, 1, 'Fresh inventory counts the cached Surface mask');
    assert.equal(baseline.resources.samples, surface.resources.samples - 2);
    assert.deepEqual(imageryAtPose.whole, baseline.whole);
    assert.deepEqual(imageryAtPose.camera, baseline.camera);
    assert.equal(baseline.resources.status, 'current', JSON.stringify(baseline.resources.errors));
    assert.equal(imageryAtPose.resources.encodedBytes - baseline.resources.encodedBytes, mapBytes);
    const warnings = [];
    if (combined.whole.calls > budget.draw_calls_max) {
      warnings.push('Whole-frame draw count ' + combined.whole.calls + ' > ' + budget.draw_calls_max +
        ' including presentation passes. At fixed camera, maps on/off: ' + imageryAtPose.whole.calls + '/' + baseline.whole.calls + '.');
    }
    for (const warning of warnings) console.log('  ' + warning);
    for (const failure of budgetFailures) console.error('  Budget failure: ' + failure);
    const map = network.requests.filter(url => mapPath.test(new URL(url).pathname));
    assert.deepEqual([...new Set(network.requests.map(url => new URL(url).origin))], [base.origin]);
    assert.deepEqual(map.map(url => new URL(url).pathname.split('/').at(-1)).sort(), ['imagery.jpg', 'travel.json']);
    assert.deepEqual(network.errors, []);
    assert.deepEqual(network.pageErrors, []);
    return {aoi, profile, overview, refined, combined, imageryAtPose, surface, disabled, baseline, labels, map, warnings,
      declaredWire, declaredTex, budget, budgetFailures,
      replay:{source:replayEnd.selected.sourceId, start:replayStart.clock.timeMs, pause:replayEnd.clock.timeMs}};
  } finally {
    release();
    await page.close();
  }
}

async function checkFailures() {
  const page = await newPage();
  const network = monitor(page);
  const [aoi] = areas;
  const photoUrl = new URL('data/' + aoi + '/imagery.jpg', base).href;
  const travelUrl = new URL('data/' + aoi + '/travel.json', base).href;
  try {
    // Change JFIF pixel density without touching compressed RGB data or size.
    const good = (await packaged(aoi)).photo;
    assert.equal(good.subarray(6,11).toString('ascii'), 'JFIF\0');
    const wrong = Buffer.from(good);
    wrong[15] ^= 2;
    assert.notEqual(hash(wrong), hash(good));
    await page.route(photoUrl, route => route.fulfill({status:200, contentType:'image/jpeg', body:wrong}), {times:1});
    await page.route(travelUrl, route => route.fulfill({status:404, body:'Intentional travel outage'}), {times:1});
    await open(page, aoi, 'mobile_ar');
    await photo(page).check();
    await travel(page).check();
    await imageryStatus(page).filter({hasText:'Showing Terrain'}).waitFor();
    await travelStatus(page).filter({hasText:'could not load'}).waitFor();
    const fallback = await renderedFrame(page);
    assert.equal(fallback.effective.baseMap, 'terrain');
    assert.equal(fallback.resources.imagery, false);
    assert.equal(fallback.resources.travel, 0);
    assert.equal(await page.locator('.wb-travel-label').count(), 0);
    await page.screenshot({path:resolve(directory, 'map-fallback.png')});
    await terrain(page).check();
    await travel(page).uncheck();
    await photo(page).check();
    await travel(page).check();
    await ready(page);
    const recovered = await renderedFrame(page);
    assert.equal(recovered.effective.baseMap, 'imagery');
    assert.equal(recovered.resources.travel, 1);
    assert.deepEqual(network.pageErrors, []);
    assert.ok(network.errors.every(error => error.url === travelUrl && /404/.test(error.text)), JSON.stringify(network.errors));
    return {fallback, recovered, expectedHttpErrors:network.errors};
  } finally {
    await page.close();
  }
}

async function checkSwitching() {
  const page = await newPage();
  const network = monitor(page);
  const [aoi, next] = areas;
  const profile = 'mobile_ar';
  const oldPhoto = new URL('data/' + aoi + '/imagery.jpg', base).href;
  const nextTravel = new URL('data/' + next + '/travel.json', base).href;
  let release, intercepted;
  const held = new Promise(resolve => {release = resolve;});
  const requested = new Promise(resolve => {intercepted = resolve;});
  const failed = [];
  page.on('requestfailed', request => failed.push({url:request.url(), reason:request.failure()?.errorText}));
  try {
    await page.route(nextTravel, async route => {
      intercepted();
      await held;
      await route.continue().catch(() => {});
    }, {times:1});
    await open(page, aoi, profile);
    await photo(page).check();
    await travel(page).check();
    await ready(page);
    await page.evaluate(() => {
      const v = window.tilepipe;
      const u = v.rendererResources().terrainGroup.children[0].material.uniforms;
      const counts = window.mapDisposals = {image:0, coverage:0};
      u.u_imagery.value.addEventListener('dispose', () => counts.image++);
      u.u_travelMask.value.addEventListener('dispose', () => counts.coverage++);
    });
    const place = page.getByLabel('Place', {exact:true});
    await place.selectOption(next);
    await Promise.race([requested, page.waitForTimeout(30000).then(() => {throw Error('Travel request was not started');})]);
    await waitContext(page, next, profile, 'settled');
    await place.selectOption(aoi);
    await waitContext(page, aoi, profile, 'settled');
    await ready(page);
    release();
    await page.waitForFunction(async expected => {
      const v = window.tilepipe;
      return new Promise(resolve => {
        const stop = v.observeFrames(frame => {
          if (frame.context.aoi !== expected || frame.effective.baseMap !== 'imagery' || !frame.effective.overlays.travel) return;
          stop();
          resolve(true);
        });
      });
    }, aoi, {timeout:15000});
    const counts = await page.evaluate(() => window.mapDisposals);
    assert.deepEqual(counts, {image:1, coverage:1});
    assert.ok(failed.some(request => request.url === nextTravel && /ABORT/.test(request.reason)), JSON.stringify(failed));
    assert.equal(network.requests.filter(url => url === oldPhoto).length, 2);
    assert.deepEqual(network.errors, []);
    assert.deepEqual(network.pageErrors, []);
    return {counts, aborted:failed.filter(request => request.url === nextTravel)};
  } finally {
    release();
    await page.close();
  }
}

try {
  for (const aoi of areas) {
    const assets = await packaged(aoi);
    for (const profile of profiles) {
      console.log('Checking ' + aoi + ' ' + profile);
      evidence.matrix.push(await checkMatrix(aoi, profile, assets));
      await writeFile(resolve(directory, 'map-context-browser.json'), JSON.stringify(evidence, null, 2));
    }
  }
  evidence.failures = await checkFailures();
  evidence.switching = await checkSwitching();
  const budgetFailures = evidence.matrix.flatMap(row => row.budgetFailures);
  assert.deepEqual(budgetFailures, [], 'Published profile limits exceeded');
  console.log('Map context verified for all six AOI/profile pairs, including failed requests and AOI switching.');
} catch (error) {
  evidence.error = error.message;
  throw error;
} finally {
  await writeFile(resolve(directory, 'map-context-browser.json'), JSON.stringify(evidence, null, 2));
  await browser.close();
}
