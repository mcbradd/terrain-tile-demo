// Browser UI/measurement checks. Use measurement_check.mjs to opt into bounded timing.
import { hostname, userInfo } from 'node:os';
import { parseArgs } from 'node:util';
import { writeJson } from './verification_process.mjs';
import { launchBrowser } from './verification_browser.mjs';

const { values, positionals } = parseArgs({ allowPositionals: true, options: {
  'skip-bench': { type: 'boolean' }, 'measurement-worker': { type: 'boolean' },
  aoi: { type: 'string' }, browser: { type: 'string' }, 'bench-out': { type: 'string' },
} });
const ORIGIN = positionals[0].replace(/\/$/, '');
const fails = [];
const check = (ok, what, detail = '') => {
  console.log((ok ? 'PASS ' : 'FAIL ') + what + (detail ? ': ' + detail : ''));
  if (!ok) fails.push(what);
};

const state = (page) => page.evaluate(() => ({
  profile: window.tilepipe.profile, look: window.tilepipe.look, debug: window.tilepipe.debug,
  step: document.body.dataset.tourStep ?? null, touring: document.body.classList.contains('touring') }));

async function until(page, pred, what, arg) {
  try {
    await page.waitForFunction(pred, arg, { timeout: 45000 });
    return true;
  } catch {
    check(false, what);
    return false;
  }
}

async function newPage(browser, foreign) {
  const page = await (await browser.newContext({ viewport: { width: 1280, height: 720 } })).newPage();
  page.on('request', (r) => {
    const u = r.url();
    const address = new URL(u);
    if (address.protocol !== 'data:' && address.origin !== new URL(ORIGIN).origin) foreign.push(u);
  });
  return page;
}

async function benchCheck(browser) {
  const foreign = [];
  const page = await newPage(browser, foreign);
  const aoi = values.aoi ? '&aoi=' + encodeURIComponent(values.aoi) : '';
  await page.goto(ORIGIN + '/?legacy=1&tour=0' + aoi);
  await page.evaluate(() => window.tilepipe.ready);
  const capability = await page.evaluate(() => {
    const gl = window.tilepipe.renderer?.getContext();
    const debug = gl?.getExtension('WEBGL_debug_renderer_info');
    return {
      timer: Boolean(gl?.getExtension('EXT_disjoint_timer_query_webgl2')),
      renderer: debug ? gl.getParameter(debug.UNMASKED_RENDERER_WEBGL) : null,
    };
  });
  if (!capability.timer || /swiftshader|software|llvmpipe/i.test(capability.renderer ?? '')) {
    console.log('UNAVAILABLE: valid hardware GPU timer is not exposed (' + JSON.stringify(capability) + ')');
    return 77;
  }
  await page.setViewportSize({ width: 640, height: 360 });
  await page.goto(ORIGIN + '/?bench=1&sustain=3&window=1' + aoi);
  await page.waitForFunction(() => document.body.dataset.bench === 'done', null, { timeout: 0 });
  const r = await page.evaluate(() => window.tilepipe.benchResult);
  const tile = await page.evaluate(() => Object.keys(window.tilepipe.tile.profiles));
  check(typeof r.device_label === 'string' && r.device_label.includes(' | '), 'bench.json has a device label', r.device_label);
  const priv = [hostname(), userInfo().username].filter((x) => x && x.length > 2);
  check(!priv.some((x) => r.device_label.toLowerCase().includes(x.toLowerCase())), 'device label carries no user or machine name');
  check(/^(EXT_disjoint_timer_query_webgl2|unavailable)$/.test(r.gpu_timer), 'gpu timer is recorded', r.gpu_timer);
  check(JSON.stringify(Object.keys(r.profiles).sort()) === JSON.stringify([...tile].sort()), 'bench covers every profile of tile.json', Object.keys(r.profiles).join(','));
  const fields = ['live_tris', 'live_draws', 'frame_ms_p50', 'frame_ms_p95', 'frac_longer_than_1p5_median', 'frames'];
  for (const [name, p] of Object.entries(r.profiles)) {
    check(fields.every((k) => k in p) && p.frames === 600, `${name}: the fields SCN-04 and PERF-01 read are unchanged`);
    check(p.frame_ms_p99 >= p.frame_ms_p95 && p.frame_ms_max >= p.frame_ms_p99, `${name}: p99 and max are ordered`);
    if (r.gpu_timer === 'unavailable') check(!('gpu_ms_p50' in p), `${name}: no GPU time is claimed without the extension`);
    else check(p.gpu_ms_p50 === undefined || p.gpu_ms_p95 >= p.gpu_ms_p50, `${name}: GPU percentiles are ordered`);
  }
  const s = r.sustained;
  check(Boolean(s) && s.window_s === 1 && s.windows.length >= 2, 'sustained run records one record per window', s && `${s.windows.length} windows`);
  check(Boolean(s) && s.windows.every((w) => w.frames > 0 && w.frame_ms_p95 >= w.frame_ms_p50), 'every window has ordered percentiles');
  check(Boolean(s) && s.windows.every((w, i) => w.t_start_s === i), 'windows start on the window grid');
  check(foreign.length === 0, 'bench makes same-origin requests only', foreign.join(' '));
  const disc = await page.evaluate(() => window.tilepipe.groundDiscEnabled);
  check(disc === false, 'bench disables the ground disc');
  check(await page.locator('#bench a[download="bench.json"]').count() === 1, 'bench.json is offered for download');
  if (values['bench-out']) writeJson(values['bench-out'], r);
  await page.close();
  return fails.length ? 1 : 0;
}

async function defaultCheck(browser) {
  const page = await newPage(browser, []);
  await page.goto(ORIGIN + '/');
  await page.getByRole('navigation',{name:'Workbench'}).waitFor();
  check(await page.evaluate(() => !document.body.classList.contains('present') && document.body.dataset.tourStep === undefined),
    'standard workbench opens without the legacy timed presenter');
  await page.goto(`${ORIGIN}/?legacy=1`);
  await page.locator('.debug-row').waitFor({state:'attached',timeout:30000});
  await until(page, () => document.body.dataset.tourStep !== undefined, 'explicit legacy page plays the timed tour');
  await page.mouse.click(600, 400); // any pointer input cancels the tour
  await until(page, () => document.body.dataset.tourStep === undefined &&
    !document.body.classList.contains('touring'), 'pointer input cancels the legacy tour and restores interaction');
  check(await page.locator('.debug-row').isVisible(), 'legacy HUD exposes debug controls');
  const buttons = await page.$$eval('#seg-profile button', (b) => b.map((x) => x.dataset.value));
  const names = await page.evaluate(() => Object.keys(window.tilepipe.tile.profiles));
  check(buttons.length === names.length && names.every((n) => buttons.includes(n)), 'HUD offers every profile of tile.json', buttons.join(','));
  for (let i = buttons.length - 1; i >= 0; i--) {
    await page.keyboard.press(String(i + 1));
    await until(page, (w) => window.tilepipe.profile === w, `key ${i + 1} selects profile ${i + 1}`, buttons[i]);
  }
  check(buttons.length >= 3, 'at least three profiles are offered', String(buttons.length));
  await page.close();
}

async function presentCheck(browser) {
  const foreign = [];
  const page = await newPage(browser, foreign);
  await page.goto(`${ORIGIN}/?present=1`);
  await page.waitForFunction(() => window.tilepipe && window.tilepipe.hud && document.querySelector('#seg-profile button'), null, { timeout: 30000 });
  await page.evaluate(() => window.tilepipe.ready);
  const init = await state(page);
  check(await page.evaluate(() => document.body.classList.contains('present')), 'present=1 sets the presenter class');
  check(init.step === null && !init.touring, 'the tour does not start by itself in presenter mode');
  await page.locator('.debug-row').waitFor({state:'attached'});
  check(!(await page.locator('.debug-row').isVisible()),'debug controls are hidden');
  await page.keyboard.press('w');
  await page.keyboard.press('o');
  check((await state(page)).debug === init.debug, 'debug keys do nothing in presenter mode');
  // The tour switches between the two ends of the triangle order (D-27). With the committed profiles that is
  // workstation (most terrain triangles) and mobile_ar (fewest), so the ids are written out, not derived.
  check(init.profile === 'workstation', 'presenter mode starts on the workstation profile', init.profile);
  const other = 'mobile_ar';
  await page.keyboard.press('ArrowRight');
  check((await state(page)).step === '0', 'right arrow starts the tour at step 0');
  await page.keyboard.press('ArrowRight');
  const s1 = await state(page);
  check(s1.step === '1' && s1.debug === 'both', 'right arrow: step 1 shows the LOD tint and wireframe');
  await page.keyboard.press('ArrowRight');
  await until(page, (o) => window.tilepipe.profile === o, 'step 2 switches profile', other);
  const s2 = await state(page);
  check(s2.step === '2' && s2.profile === other, 'right arrow: step 2 shows the other profile', s2.profile);
  await page.keyboard.press('ArrowLeft');
  await until(page, (p) => window.tilepipe.profile === p, 'left arrow restores the profile', init.profile);
  const back = await state(page);
  check(back.step === '1' && back.profile === init.profile && back.debug === 'both', 'left arrow goes back to step 1 with its state');
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowRight');
  await until(page, (o) => window.tilepipe.profile === o, 'step 3 on the other profile', other);
  const s3 = await state(page);
  check(s3.step === '3' && s3.look === 'additive' && s3.debug === 'none', 'right arrow: step 3 sets the additive look', JSON.stringify(s3));
  await page.keyboard.press('ArrowRight');
  await until(page, (initial) => window.tilepipe.profile === initial.profile &&
    window.tilepipe.look === initial.look && window.tilepipe.debug === 'none' &&
    document.body.dataset.tourStep === undefined && !document.body.classList.contains('touring'),
  'the last step restores the profile and ends the tour', init);
  const end = await state(page);
  check(end.step === null && end.profile === init.profile && end.look === init.look && end.debug === 'none' && !end.touring,
    'a right arrow past the last step ends the tour and restores profile and look', JSON.stringify(end));
  check(foreign.length === 0, 'presenter mode makes same-origin requests only', foreign.join(' '));
  await page.close();
}

async function run() {
  const measurement = values['measurement-worker'];
  const browser = await launchBrowser(values.browser, { headless: !measurement, software: !measurement });
  if (!browser) return measurement ? 2 : 77;
  try {
    if (measurement) return await benchCheck(browser);
    await defaultCheck(browser);
    await presentCheck(browser);
    console.log(fails.length ? fails.length + ' check(s) failed' : 'all functional checks passed');
    return fails.length ? 1 : 0;
  } finally {
    await browser.close();
  }
}

process.exitCode = await run();
