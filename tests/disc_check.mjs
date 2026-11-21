// Ground disc counts (X6): in the opaque look the viewer draws a 96-triangle disc, one draw, that no rule counts.
// For every profile of tile.json this loads the profile, draws it in the opaque look with the disc on and off, and
// prints one `DISC <json>` line with the live counts of both. tests/test_x6.py compares them with the profile limits.
// Usage: node tests/disc_check.mjs <origin>   (where site/ is served, e.g. http://127.0.0.1:8000)
// Exit 0 pass, 1 fail, 77 no headless browser.
const ORIGIN = process.argv[2].replace(/\/$/, '');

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
  const page = await (await browser.newContext({ viewport: { width: 1280, height: 720 } })).newPage();
  let failed = false;
  page.on('pageerror', (e) => { failed = true; console.log(`FAIL page error: ${e.message}`); });
  await page.goto(`${ORIGIN}/?tour=0&probe=1`);
  await page.evaluate(() => window.tilepipe.ready);
  const out = await page.evaluate(async () => {
    const v = window.tilepipe;
    const frames = async () => {
      for (let i = 0; i < 4; i++) await new Promise((r) => requestAnimationFrame(r));
      return { ...v.sceneInfo };
    };
    const res = { disc: v.groundDisc, profiles: {} };
    for (const name of Object.keys(v.tile.profiles)) {
      await v.setProfile(name);
      v.setLook('opaque');
      v.setGroundDisc(true);
      v.hud.refresh();
      const on = await frames();
      const note = document.getElementById('disc-note');
      const noteOn = { hidden: note.hidden, text: note.textContent };
      v.setGroundDisc(false);
      v.hud.refresh();
      const off = await frames();
      res.profiles[name] = { on, off, noteOn, noteOffHidden: note.hidden };
    }
    return res;
  });
  console.log(`DISC ${JSON.stringify(out)}`);
  await browser.close();
  return failed ? 1 : 0;
}

run().then((c) => process.exit(c), (e) => { console.error(e); process.exit(1); });
