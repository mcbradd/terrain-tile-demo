// Baseline controls, correctness and tour. Measurement has its own entry point.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { parseArgs } from 'node:util';
import { launchBrowser } from './verification_browser.mjs';

const { values, positionals } = parseArgs({ allowPositionals: true, options: {
  'skip-bench': { type: 'boolean' }, case: { type: 'string' }, aoi: { type: 'string' },
  profile: { type: 'string' }, browser: { type: 'string' }, software: { type: 'boolean' },
  diagnostics: { type: 'string' }, 'break-control': { type: 'boolean' },
} });
if (positionals.length !== 1) throw new Error('Use wp10_check.mjs <base> [--case probe|controls|tour] [--skip-bench]');
const ORIGIN = positionals[0].replace(/\/$/, '');
const cfg = await getJson(ORIGIN + '/config.json');
const AOI = values.aoi ?? cfg.aoi;
const profile = values.profile ?? 'workstation';
const url = (query) => ORIGIN + '/?aoi=' + encodeURIComponent(AOI) + '&' + query;
const fails = [];
const check = (ok, what, detail = '') => {
  console.log((ok ? 'PASS ' : 'FAIL ') + what + (detail ? ': ' + detail : ''));
  if (!ok) fails.push(what);
};

async function getJson(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new Error('HTTP ' + response.status + ' for ' + url);
  return response.json();
}

const frames = (page, n) => page.evaluate(async (k) => {
  for (let i = 0; i < k; i++) await new Promise((r) => requestAnimationFrame(r));
}, n);

// Height at tile-local (x, z) read straight from the .bin file, independent of the viewer's code.
async function binHeight(tile, x, z) {
  const buf = Buffer.from(await (await fetch(`${ORIGIN}/data/${AOI}/${tile.textures[0].file}`)).arrayBuffer());
  const n = tile.textures[0].width;
  const fx = x / tile.cell_m - 0.5;
  const fz = z / tile.cell_m - 0.5;
  const c = Math.floor(fx);
  const r = Math.floor(fz);
  const texel = (rr, cc) => (buf[(rr * n + cc) * 2] * 65280 / 255 + buf[(rr * n + cc) * 2 + 1] * 255 / 255) / 65535;
  const tx = fx - c;
  const tz = fz - r;
  const v = (texel(r, c) * (1 - tx) + texel(r, c + 1) * tx) * (1 - tz)
    + (texel(r + 1, c) * (1 - tx) + texel(r + 1, c + 1) * tx) * tz;
  return tile.height.min + v * (tile.height.max - tile.height.min);
}

async function probeCheck(page, tile, logs) {
  // ---- G4 probe ----
  await page.goto(`${ORIGIN}/?aoi=${AOI}&probe=1&tour=0&profile=${profile}`);
  await page.evaluate(() => window.tilepipe.ready);
  await frames(page, 3);
  const line = logs.find((l) => l.startsWith('PROBE '));
  check(Boolean(line), 'probe line logged');
  if (!line) throw new Error('Probe did not log a coordinate record');
  const probe = JSON.parse(line.slice(6));
  const center = tile.extent_m / 2;
  check(await page.evaluate(() => window.tilepipe.profile) === profile, 'requested profile is rendered', profile);
  console.log(`PROBE ${line.slice(6)}`);
  check(probe.easting === tile.origin.E0 + center, 'probe easting is E0 + 5120', `${probe.easting}`);
  check(probe.northing === tile.origin.N_top - center, 'probe northing is N_top - 5120', `${probe.northing}`);
  const expect = await binHeight(tile, center, center);
  check(Math.abs(probe.elevation_m - expect) < 1e-6, 'probe elevation equals the height texture', `${probe.elevation_m} vs ${expect}`);
  check(probe.mgrs === tile.mgrs.center, 'probe MGRS equals tile.mgrs.center', `${probe.mgrs}`);

  // ---- cursor march: aim the pointer at the screen position of TL (5120, 5120) ----
  const hit = await page.evaluate(async () => {
    const v = window.tilepipe;
    const THREE_V = v.camera.position.constructor;
    const p = new THREE_V(0, 0, 0);
    p.y = (v.hud.readoutAt(v.tile.extent_m / 2, v.tile.extent_m / 2).elevation_m - v.tile.height.min) * v.exaggeration / v.tile.table.scale + 0.010;
    p.project(v.camera);
    const rect = document.getElementById('view').getBoundingClientRect();
    return { x: ((p.x + 1) / 2) * rect.width, y: ((1 - p.y) / 2) * rect.height };
  });
  await page.mouse.move(hit.x, hit.y);
  await frames(page, 4);
  const cur = await page.evaluate(() => window.tilepipe.lastReadout);
  check(cur && Math.hypot(cur.x - center, cur.z - center) < 200, 'cursor march lands near the aimed point',
    cur ? `${cur.x.toFixed(0)}, ${cur.z.toFixed(0)}` : 'no hit');
  const txt = await page.locator('#cursor').innerText();
  check(/NAVD88/.test(txt) && txt.includes('MGRS ' + tile.mgrs.center.slice(0, 3)) && /Slope/.test(txt), 'cursor panel text', txt.replace(/\n/g, ' | '));

}

async function controlsCheck(page, tile) {
  await page.goto(url('legacy=1&tour=0&profile=workstation'));
  await page.evaluate(() => window.tilepipe.ready);
  await frames(page, 3);
  if (values.software && values.browser !== 'firefox') {
    const renderer = await page.evaluate(() => {
      const gl = window.tilepipe.renderer.getContext();
      const debug = gl.getExtension('WEBGL_debug_renderer_info');
      return debug ? gl.getParameter(debug.UNMASKED_RENDERER_WEBGL) : '';
    });
    check(/SwiftShader/i.test(renderer), 'software WebGL renderer', renderer);
  }
  const buttons = await page.locator('#seg-profile button').evaluateAll((items) => items.map((item) => item.dataset.value));
  check(JSON.stringify([...buttons].sort()) === JSON.stringify(Object.keys(tile.profiles).sort()),
    'profile controls cover every advertised profile', buttons.join(','));
  // ---- every control and key of 13.5 ----
  const st = () => page.evaluate(() => {
    const v = window.tilepipe;
    return { profile: v.profile, look: v.look, exag: v.exaggeration, ...v.toggles, debug: v.debug,
      hidden: document.getElementById('hud').classList.contains('hidden') };
  });
  const key = async (k) => { await page.keyboard.press(k); await frames(page, 2); };
  if (values['break-control']) {
    await key('w');
    check((await st()).debug === 'wireframe', 'key W toggles wireframe');
    return;
  }
  for (const [index, id] of buttons.entries()) {
    await key(String(index + 1));
    await page.waitForFunction((p) => window.tilepipe.profile === p, id);
    check((await st()).profile === id, 'profile shortcut selects ' + id);
  }
  await key('1');
  await page.waitForFunction(() => window.tilepipe.profile === 'workstation');
  await key('2');
  await page.waitForFunction(() => window.tilepipe.profile === 'mobile_ar');
  check((await st()).profile === 'mobile_ar', 'key 2 selects mobile_ar');
  await key('1');
  await page.waitForFunction(() => window.tilepipe.profile === 'workstation');
  check((await st()).profile === 'workstation', 'key 1 selects workstation');
  await key('l');
  check((await st()).look === 'additive', 'key L toggles look');
  await key('l');
  await key('e');
  check((await st()).exag === 2, 'key E steps exaggeration', `${(await st()).exag}`);
  await key('e');
  await key('e');
  await key('e');
  check((await st()).exag === 1.5, 'key E cycles back to 1.5');
  await key('c');
  check((await st()).contours === false, 'key C toggles contours');
  await key('g');
  check((await st()).grid === false, 'key G toggles grid');
  await key('w');
  check((await st()).debug === 'wireframe', 'key W toggles wireframe');
  await key('w');
  check((await st()).debug === 'none', 'key W toggles wireframe off');
  await page.evaluate(() => { window.tilepipe.camera.position.set(1, 1, 1); });
  await key('r');
  const home = await page.evaluate(() => window.tilepipe.camera.position.toArray());
  check(Math.abs(home[1] - 1.9 * Math.sin(32 * Math.PI / 180) - 0.05) < 1e-3, 'key R resets the camera');
  await key('h');
  check((await st()).hidden === true, 'key H hides the HUD');
  await key('h');
  check((await st()).hidden === false, 'key H shows the HUD');
  // buttons and checkboxes
  const profileTimeout = values.software && process.env.GITHUB_ACTIONS === 'true' ? 40_000 : 15_000;
  for (const expected of ['mobile_ar', 'workstation']) {
    await page.click(`#seg-profile button[data-value="${expected}"]`);
    try {
      await page.waitForFunction((name) => window.tilepipe.profile === name, expected,
        { polling: 100, timeout: profileTimeout });
    } catch (error) {
      throw new Error(`Profile button did not apply ${expected}: ${error.message}`, { cause: error });
    }
    check((await st()).profile === expected, `profile button selects ${expected}`);
  }
  await page.click('#seg-look button[data-value="additive"]');
  check((await st()).look === 'additive', 'Look control');
  await page.click('#seg-look button[data-value="opaque"]');
  await page.click('#seg-exag button[data-value="3"]');
  check((await st()).exag === 3, 'Exaggeration control');
  await page.click('#seg-exag button[data-value="1.5"]');
  await page.uncheck('#chk-entities');
  check((await st()).entities === false, 'Entities checkbox');
  await page.check('#chk-entities');
  await page.uncheck('#chk-contours');
  check((await st()).contours === false, 'Contours checkbox');
  await page.check('#chk-contours');
  await page.uncheck('#chk-grid');
  await page.check('#chk-grid');
  await page.check('#dbg-wireframe');
  check((await st()).debug === 'wireframe', 'Debug Wireframe');
  await page.check('#dbg-lod');
  check((await st()).debug === 'lod', 'Debug LOD tint');
  await page.check('#dbg-none');
  const budget = await page.locator('#budget').innerText();
  check(/ASSUMED class:/.test(budget) && /No headset performance was measured\./.test(budget) && /budget-forced/.test(budget)
    && /MiB/.test(budget) && /Full report/.test(budget), 'Budget panel text', budget.replace(/\n/g, ' | ').slice(0, 300));
  check(/PASS|WARN|FAIL/.test(await page.locator('#budget .chip').innerText()), 'Budget chip carries its word');
  const chipText = await page.locator('#budget .chip').innerText();
  const report = await getJson(ORIGIN + '/data/' + AOI + '/validation.json');
  const {fail,warn} = report.summary['profile:workstation'];
  const verdict = fail > 0 ? 'FAIL' : 'PASS';
  const expectedChip = warn > 0 ? verdict + ', ' + warn + ' warning' + (warn === 1 ? '' : 's') : verdict;
  check(chipText === expectedChip,'HUD verdict and warning count match the published validation summary',chipText);
  await page.click('#btn-about');
  const about = await page.locator('#about').innerText();
  check(/Report/.test(about) && /Repository/.test(about) && /Video/.test(about), 'About panel links');
  // collapse below 720 px
  await page.setViewportSize({ width: 600, height: 700 });
  check(!(await page.locator('#view-panel').isVisible()) && await page.locator('#toggles').isVisible(),
    'Budget and View collapse behind buttons under 720 px');
  await page.click('#toggles button:nth-child(2)');
  check(await page.locator('#view-panel').isVisible(), 'View button opens the View panel');
  await page.setViewportSize({ width: 1280, height: 720 });

}

async function tourCheck(ctx, tile, newPage) {
  // ---- tour: plays, captions, cancel on input, restores profile and look ----
  // Each step is read from body[data-tour-step], which the tour sets in the same frame as that step's caption and
  // state, polled every animation frame. No wall-clock timing: a loaded machine only makes the steps late.
  const TOUR_WAIT = 60000;
  // Steps are recorded as they are set (a MutationObserver runs right after the tour's synchronous update), so a
  // slow software-GL runner that paints rarely cannot skip past a step between two polls.
  const recordTour = (pg) => pg.addInitScript(() => {
    window.__tourSteps = {};
    new MutationObserver(() => {
      const k = document.body.dataset.tourStep;
      if (k === undefined || k in window.__tourSteps) return;
      const v = window.tilepipe;
      window.__tourSteps[k] = { caption: document.getElementById('caption').innerText, look: v.look, debug: v.debug };
    }).observe(document, { subtree: true, attributes: true, attributeFilter: ['data-tour-step'] });
    // Every profile the viewer switches to, in order. On a slow runner the tour can end before the mobile_ar load
    // lands, and the restore to the initial profile follows at once, so polling may never see mobile_ar.
    window.__profiles = [];
    let viewer;
    Object.defineProperty(window, 'tilepipe', { configurable: true, get: () => viewer, set: (v) => {
      viewer = v;
      let p = v.profile;
      Object.defineProperty(v, 'profile', { configurable: true, enumerable: true, get: () => p,
        set: (x) => { p = x; window.__profiles.push(x); } });
    } });
  });
  const tourStep = (pg, n) => pg.waitForFunction((k) => window.__tourSteps?.[k] ?? null,
    String(n), { timeout: TOUR_WAIT }).then((h) => h.jsonValue());
  const tourPage = await newPage(ctx);
  await recordTour(tourPage);
  await tourPage.goto(`${ORIGIN}/?aoi=${AOI}&profile=workstation&tour=1`);
  await tourPage.evaluate(() => window.tilepipe.ready);
  const s0 = await tourStep(tourPage, 0);
  check(s0.caption.startsWith((tile.extent_m / 1000) + ' km of ' + tile.name), 'tour caption 1', s0.caption);
  const s1 = await tourStep(tourPage, 1);
  check(s1.debug === 'both' && s1.caption.startsWith('Geometry is chosen'), 'tour caption 2 with LOD tint and wireframe',
    `${s1.debug}: ${s1.caption}`);
  check(!(await tourPage.locator('#cursor').isVisible()) && await tourPage.locator('#budget').isVisible(),
    'tour hides Cursor and View, keeps Budget');
  const s2 = await tourStep(tourPage, 2);
  check(/^Mobile AR budget: [\d,]+ triangles, [\d.]+ px of terrain error$/.test(s2.caption), 'tour caption 3', s2.caption);
  await tourPage.waitForFunction(() => window.__profiles.includes('mobile_ar'), null, { timeout: TOUR_WAIT });
  const s3 = await tourStep(tourPage, 3);
  check(s3.look === 'additive' && s3.caption.startsWith('Preview for see-through displays'), 'tour caption 4',
    `${s3.look}: ${s3.caption}`);
  await tourPage.waitForSelector('#caption[hidden]', { state: 'attached', timeout: TOUR_WAIT });
  await tourPage.waitForFunction(() => window.tilepipe.profile === 'workstation' && window.tilepipe.look === 'opaque',
    null, { timeout: TOUR_WAIT });
  check((await tourPage.evaluate(() => window.tilepipe.debug)) === 'none', 'tour ends with the initial profile and look');
  await tourPage.close();

  const cancelPage = await newPage(ctx);
  await recordTour(cancelPage);
  await cancelPage.goto(`${ORIGIN}/?aoi=${AOI}&profile=workstation&tour=1`);
  await cancelPage.evaluate(() => window.tilepipe.ready);
  await tourStep(cancelPage, 1);
  await cancelPage.mouse.move(300, 300);
  await cancelPage.mouse.down();
  await cancelPage.mouse.up();
  await cancelPage.waitForSelector('#caption[hidden]', { state: 'attached', timeout: TOUR_WAIT });
  const after = await cancelPage.evaluate(() => ({ p: window.tilepipe.profile, l: window.tilepipe.look, d: window.tilepipe.debug,
    touring: document.body.classList.contains('touring') }));
  check(after.p === 'workstation' && after.l === 'opaque' && after.d === 'none' && !after.touring, 'pointer input cancels the tour', JSON.stringify(after));
  await cancelPage.evaluate(() => document.getElementById('btn-tour').click());
  await cancelPage.waitForSelector('#caption:not([hidden])', { timeout: TOUR_WAIT });
  await cancelPage.keyboard.press('x');
  await cancelPage.waitForSelector('#caption[hidden]', { state: 'attached', timeout: TOUR_WAIT });
  check(true, 'Play tour starts it and a key cancels it');
  await cancelPage.close();

}

async function run() {
  if (!Object.hasOwn(cfg.aois, AOI)) throw new Error('Missing expected AOI ' + AOI);
  const tile = await getJson(ORIGIN + '/data/' + AOI + '/tile.json');
  if (!Object.hasOwn(tile.profiles, profile)) throw new Error('Missing expected profile ' + profile);
  const browser = await launchBrowser(values.browser, { software: values.software });
  if (!browser) return 77;
  const offOrigin = new Set();
  const notFound = new Set();
  const logs = [];
  const benchNavigations = [];
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1 });
  ctx.setDefaultTimeout(15_000);
  ctx.setDefaultNavigationTimeout(30_000);
  ctx.on('request', (req) => {
    const target = new URL(req.url());
    if (!['data:', 'blob:'].includes(target.protocol) && !target.href.startsWith(ORIGIN + '/')) {
      offOrigin.add(target.href);
    }
    if (req.isNavigationRequest() && target.searchParams.get('bench') === '1') benchNavigations.push(target.href);
  });
  ctx.on('response', (res) => {
    if (res.status() >= 400) notFound.add(res.status() + ' ' + res.url());
  });
  async function newPage(context) {
    const page = await context.newPage();
    page.on('pageerror', (error) => check(false, 'page error', error.message));
    page.on('console', (message) => logs.push(message.text()));
    if (values['break-control']) {
      await page.addInitScript(() => window.addEventListener('keydown', (event) => {
        if (event.key.toLowerCase() === 'w') event.stopImmediatePropagation();
      }, true));
    }
    return page;
  }

  const cases = {
    probe: async () => { const page = await newPage(ctx); await probeCheck(page, tile, logs); },
    controls: async () => { const page = await newPage(ctx); await controlsCheck(page, tile); },
    tour: () => tourCheck(ctx, tile, newPage),
  };
  try {
    if (values.case && !Object.hasOwn(cases, values.case)) throw new Error('Unknown test case ' + values.case);
    for (const runCase of values.case ? [cases[values.case]] : Object.values(cases)) await runCase();
    check(benchNavigations.length === 0, 'functional checks never enter bench mode', benchNavigations.join(', '));
    check(offOrigin.size === 0, 'same-origin requests only', [...offOrigin].join(', '));
    check(notFound.size === 0, 'no request is answered with an error status', [...notFound].join(', '));
  } catch (error) {
    check(false, 'browser case did not finish', error.stack);
  } finally {
    if (fails.length && values.diagnostics) {
      mkdirSync(dirname(values.diagnostics), { recursive: true });
      writeFileSync(values.diagnostics + '.browser.log', logs.join('\n') + '\n');
      const page = ctx.pages().at(-1);
      await page?.screenshot({ path: values.diagnostics + '.png', timeout: 3000 })
        .catch((error) => console.error('Screenshot unavailable: ' + error.message));
    }
    await browser.close();
  }
  return fails.length ? 1 : 0;
}

process.exitCode = await run();
