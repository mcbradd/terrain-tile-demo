// Scatter browser check (Deviation D-23): lazy fetch, live draw and triangle counts, HUD count, class view.
// Usage: node tests/scatter_check.mjs <origin>   (where site/ is served, e.g. http://127.0.0.1:8000)
// Exit 0 pass, 1 fail, 77 no headless browser.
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

const counts = (page) => page.evaluate(async () => {
  for (let i = 0; i < 4; i++) await new Promise((r) => requestAnimationFrame(r));
  const v = window.tilepipe;
  return { ...v.sceneInfo, prof: v.tile.profiles[v.profile].scatter,
    text: document.getElementById('scatter-count').textContent };
});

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
  const page = await (await browser.newContext({ viewport: { width: 1600, height: 900 } })).newPage();
  const fetched = [];
  page.on('request', (r) => { if (/\/scatter_[^/]+$/.test(r.url())) fetched.push(r.url()); });
  page.on('pageerror', (e) => check(false, 'page error', e.message));
  await page.goto(`${ORIGIN}/?tour=0&probe=1&profile=workstation`);
  await page.evaluate(() => window.tilepipe.ready);
  await page.waitForSelector('#chk-scatter');
  const off = await counts(page);
  check(fetched.length === 0, 'no scatter file is fetched while the views are off', fetched.join(', '));
  check(/^Scatter: [\d,]+ instances, [\d,]+ triangles, \d+ draws \(hidden\)$/.test(off.text), 'HUD counts hidden scatter',
    off.text);

  for (const name of ['workstation', 'mobile_ar']) {
    if (name !== 'workstation') {
      await page.keyboard.press('3'); // HUD key: switch to mobile_ar (third in HUD order, D-27) and refresh the panel
      await page.waitForFunction((n) => window.tilepipe.profile === n, name);
    }
    const base = await page.evaluate(async () => {
      window.tilepipe.setToggles({ scatter: false });
      window.tilepipe.hud.refresh(); // unticks the checkbox, so the click below turns the scatter on
      for (let i = 0; i < 4; i++) await new Promise((r) => requestAnimationFrame(r));
      return window.tilepipe.sceneInfo;
    });
    await page.click('#chk-scatter');
    await page.evaluate(() => window.tilepipe.scatterReady);
    const on = await counts(page);
    check(on.calls - base.calls === on.prof.draws, `${name}: scatter adds ${on.prof.draws} draws`,
      `${base.calls} -> ${on.calls}`);
    check(on.triangles - base.triangles === on.prof.tris, `${name}: scatter adds its triangles`,
      `${base.triangles} -> ${on.triangles}, expected +${on.prof.tris}`);
    const n = Object.values(on.prof.instances).reduce((a, b) => a + b, 0);
    check(on.text.startsWith(`Scatter: ${n.toLocaleString('en-US')} instances`) && !on.text.includes('hidden'),
      `${name}: HUD counts ${n} drawn instances`, on.text);
  }

  await page.click('#chk-classes');
  const cls = await page.evaluate(async () => {
    await window.tilepipe.scatterReady;
    for (let i = 0; i < 4; i++) await new Promise((r) => requestAnimationFrame(r));
    const g = window.tilepipe.renderer.getContext();
    return { err: g.getError(), toggled: window.tilepipe.toggles.classes };
  });
  check(cls.toggled && cls.err === 0, 'Surface classes checkbox draws the class view with no GL error', `${cls.err}`);
  await browser.close();
  return fails.length ? 1 : 0;
}

process.exit(await run());
