// Map layers browser check (Deviation D-26): lazy fetch, live draw and triangle counts, overlay drawn, credit and
// synthetic label, track replay with play and pause, and the track's UTM and MGRS readout.
// Usage: node tests/layers_check.mjs <origin>   (where site/ is served, e.g. http://127.0.0.1:8000)
// Exit 0 pass, 1 fail, 77 no headless browser.
import {RGFormat, RGBAFormat} from 'three';

const ORIGIN = process.argv[2].replace(/\/$/, '');
const fails = [];
const check = (ok, what, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${what}${detail ? `: ${detail}` : ''}`);
  if (!ok) fails.push(what);
};

async function launch(chromium) {
  for (const o of [{}, { channel: 'chrome' }, { channel: 'msedge' }]) {
    try {
      return await chromium.launch({ headless: true, args: ['--enable-unsafe-swiftshader'], ...o });
    } catch {
      // try the next browser
    }
  }
  return null;
}

const frames = (page) => page.evaluate(async () => {
  for (let i = 0; i < 4; i++) await new Promise((r) => requestAnimationFrame(r));
  return window.tilepipe.sceneInfo;
});

// Mean RGB of the drawn frame, read from the canvas (preserveDrawingBuffer is off, so read inside a frame).
const meanColor = (page) => page.evaluate(() => new Promise((resolve) => {
  const v = window.tilepipe;
  v.onFrame = () => {
    v.onFrame = null;
    const g = v.renderer.getContext();
    const w = g.drawingBufferWidth;
    const h = g.drawingBufferHeight;
    const px = new Uint8Array(w * h * 4);
    g.readPixels(0, 0, w, h, g.RGBA, g.UNSIGNED_BYTE, px);
    let s = 0;
    for (let i = 0; i < px.length; i += 4) s += px[i] + px[i + 1] + px[i + 2];
    resolve(s / (w * h));
  };
}));

// Draw the identical map twice on the actual terrain shader, keeping the view
// and paused track fixed. Removing phase in reduced motion must leave coverage unchanged.
const overlayParity = (page) => page.evaluate(async ({RGFormat,RGBAFormat}) => {
  const viewer = window.tilepipe;
  const {terrainGroup,renderer} = viewer.rendererResources();
  const uniforms = [...new Set(terrainGroup.children.map(object => object.material.uniforms.u_layers))];
  const texture = uniforms[0].value;
  const {width,height,data} = texture.image;
  if (texture.format !== RGBAFormat || data.length !== width*height*4)
    return {packed:false,width,height,bytes:data.length};

  const read = () => new Promise(resolve => {
    viewer.onFrame = () => {
      viewer.onFrame = null;
      const gl = renderer.getContext();
      const rgba = new Uint8Array(gl.drawingBufferWidth*gl.drawingBufferHeight*4);
      gl.readPixels(0,0,gl.drawingBufferWidth,gl.drawingBufferHeight,gl.RGBA,gl.UNSIGNED_BYTE,rgba);
      resolve(rgba);
    };
  });
  const coverage = new Uint8Array(width*height*2);
  for (let i=0;i<width*height;i++) {
    coverage[i*2]=data[i*4];
    coverage[i*2+1]=data[i*4+1];
  }
  const coverageTexture = new texture.constructor(coverage,width,height,RGFormat,texture.type);
  Object.assign(coverageTexture,{colorSpace:texture.colorSpace,flipY:texture.flipY,generateMipmaps:texture.generateMipmaps,
    minFilter:texture.minFilter,magFilter:texture.magFilter,needsUpdate:true});
  const playing = viewer.layers.playing;
  viewer.layers.setPlaying(false);
  try {
    const packed = await read();
    const texturesBefore = renderer.info.memory.textures;
    uniforms.forEach(uniform => {uniform.value=coverageTexture;});
    const coverageOnly = await read();
    uniforms.forEach(uniform => {uniform.value=texture;});
    coverageTexture.dispose();
    return {packed:true,width,height,bytes:data.length,
      identical:packed.every((value,index) => value === coverageOnly[index]),sampled:packed.length,
      disposed:renderer.info.memory.textures === texturesBefore,
      glError:renderer.getContext().getError()};
  } finally {
    uniforms.forEach(uniform => {uniform.value=texture;});
    coverageTexture.dispose();
    viewer.layers.setPlaying(playing);
  }
}, {RGFormat,RGBAFormat});

async function run() {
  let chromium;
  try {
    ({ chromium } = await import('playwright'));
  } catch {
    console.log('SKIP: playwright is not installed');
    return 77;
  }
  const browser = await launch(chromium);
  if (!browser) {
    console.log('SKIP: no headless browser available to Playwright');
    return 77;
  }
  for (const aoi of ['anza_borrego_01', 'st_helens_01']) {
    const page = await (await browser.newContext({ viewport: { width: 1600, height: 900 } })).newPage();
    const fetched = [];
    const foreign = [];
    page.on('request', (r) => {
      if (/\/layer_[^/]+$/.test(r.url())) fetched.push(r.url());
      if (new URL(r.url()).origin !== new URL(ORIGIN).origin) foreign.push(r.url());
    });
    page.on('pageerror', (e) => check(false, `${aoi}: page error`, e.message));
    await page.goto(`${ORIGIN}/?tour=0&probe=1&profile=mobile_ar&aoi=${aoi}`);
    await page.evaluate(() => window.tilepipe.ready);
    await page.waitForSelector('#chk-layers');
    const L = await page.evaluate(() => window.tilepipe.tile.layers);
    const base = await frames(page);
    const c0 = await meanColor(page);
    check(fetched.length === 0, `${aoi}: no layer file is fetched while the view is off`, fetched.join(', '));
    const credit = await page.evaluate(() => [...document.querySelectorAll('#title .credit')].map((e) => e.textContent));
    check(credit.includes(L.streams.credit), `${aoi}: HUD shows the stream credit`, credit.join(' | '));

    await page.click('#chk-layers');
    await page.evaluate(() => window.tilepipe.layersReady);
    const on = await frames(page);
    check(fetched.length === 2, `${aoi}: turning the view on fetches the two layer files`, `${fetched.length}`);
    check(on.calls - base.calls === L.draws, `${aoi}: layers add ${L.draws} draw`, `${base.calls} -> ${on.calls}`);
    check(on.triangles - base.triangles === L.marker_tris, `${aoi}: layers add ${L.marker_tris} triangles`,
      `${base.triangles} -> ${on.triangles}`);
    const c1 = await meanColor(page);
    check(Math.abs(c1 - c0) > 0.05, `${aoi}: the overlay changes the drawn terrain`, `${c0.toFixed(3)} -> ${c1.toFixed(3)}`);
    const gl = await page.evaluate(() => window.tilepipe.renderer.getContext().getError());
    check(gl === 0, `${aoi}: no GL error with the overlay on`, `${gl}`);

    // Hold water still so the two frames compare only the coverage texture format.
    await page.emulateMedia({reducedMotion:'reduce'});
    await page.waitForFunction(() => !window.tilepipe.rendererResources().terrainGroup.children[0]
      .material.uniforms.u_animateStreams.value);
    const parity = await overlayParity(page).finally(() => page.emulateMedia({reducedMotion:'no-preference'}));
    check(parity.packed && parity.width === L.overlay.width && parity.height === L.overlay.width &&
      parity.bytes === L.overlay.width ** 2 * 4, `${aoi}: layer texture packs coverage and phase at the source resolution`, JSON.stringify(parity));
    check(parity.identical && parity.sampled > 0 && parity.disposed && parity.glError === 0,
      `${aoi}: reduced-motion pixels match a coverage-only mask and the temporary texture disposes`);

    // replay: time moves while playing, stops while paused; the readout follows the marker
    const t0 = await page.evaluate(() => window.tilepipe.layers.current().t);
    await page.waitForTimeout(600);
    const t1 = await page.evaluate(() => window.tilepipe.layers.current().t);
    check(t1 > t0, `${aoi}: the track replays while playing`, `${t0.toFixed(1)} -> ${t1.toFixed(1)} s`);
    await page.click('#btn-track');
    const p0 = await page.evaluate(() => window.tilepipe.layers.current().t);
    await page.waitForTimeout(400);
    const p1 = await page.evaluate(() => window.tilepipe.layers.current().t);
    const label = await page.textContent('#btn-track');
    check(p1 === p0 && label === 'Play track', `${aoi}: Pause track stops the replay`, `${p0} -> ${p1}, ${label}`);

    await page.evaluate(() => window.tilepipe.layers.seek(0)); // the track's first fix is at t_s = 0
    await page.waitForTimeout(400);
    const r = await page.evaluate(() => ({ text: document.getElementById('track-readout').innerText,
      readout: window.tilepipe.trackReadout, cur: window.tilepipe.layers.current() }));
    const s = L.track.start;
    check(r.text.startsWith('Track, synthetic: t = 0 s'), `${aoi}: the track readout is labeled synthetic`, r.text);
    check(Math.abs(r.readout.easting - s.E) < 0.5 && Math.abs(r.readout.northing - s.N) < 0.5,
      `${aoi}: track UTM at t = 0 matches the start projected in the pipeline`,
      `${r.readout.easting.toFixed(2)}, ${r.readout.northing.toFixed(2)} vs ${s.E.toFixed(2)}, ${s.N.toFixed(2)}`);
    const sameSquare = r.readout.mgrs && r.readout.mgrs.slice(0, 5) === s.mgrs.slice(0, 5);
    const dE = Math.abs(Number(r.readout.mgrs.slice(5, 10)) - Number(s.mgrs.slice(5, 10)));
    const dN = Math.abs(Number(r.readout.mgrs.slice(10)) - Number(s.mgrs.slice(10)));
    check(sameSquare && dE <= 1 && dN <= 1, `${aoi}: track MGRS at t = 0 matches the mgrs library within 1 m`,
      `${r.readout.mgrs} vs ${s.mgrs}`);

    await page.click('#chk-layers');
    const off = await frames(page);
    check(off.calls === base.calls && off.triangles === base.triangles, `${aoi}: turning the view off restores the counts`,
      `${off.calls} calls, ${off.triangles} tris`);
    check(foreign.length === 0, `${aoi}: every request is same-origin`, foreign.join(', '));
    await page.close();
  }
  await browser.close();
  return fails.length ? 1 : 0;
}

process.exit(await run());
