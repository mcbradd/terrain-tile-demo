import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {launchBrowser} from './verification_browser.mjs';
import {launchStableBrowser} from '../tools/release/stable_browser.mjs';

const base = new URL(process.argv[2] ?? 'http://127.0.0.1:8293/');
const browserName = process.env.EXPERIENCE_BROWSER ?? 'chromium';
const browser = await launchBrowser(browserName,{software:true});
if (!browser) throw new Error('Required Chromium browser unavailable');
const field = (page,label) => page.getByRole('spinbutton',{name:label,exact:true});
async function enterCoordinate(page,label,value,{touch = false} = {}) {
  const input = field(page,label);
  if (touch) await input.tap();
  // The Firefox driver can append to an existing number or drop its leading minus with fill().
  await input.press('ControlOrMeta+a');
  await input.pressSequentially(String(value));
  await input.press('Tab');
  assert.equal(await input.evaluate(control => control.valueAsNumber),value,label);
}
const hostedFirefox = browserName === 'firefox' && process.env.TERRAIN_HOSTED_CANDIDATE === '1';
const settled = (page, timeout = 30000) => page.waitForFunction(
  () => window.tilepipe?.frameSurface?.coverage === 'settled', undefined, {polling:100,timeout},
);
try {
  const config = await fetch(new URL('config.json',base)).then(response => response.json());
  const page = await browser.newPage({viewport:{width:1366,height:768}});
  const requested = [];
  const errors = [];
  page.on('request',request => requested.push(request.url()));
  page.on('pageerror',error => errors.push(error.message));
  for (const aoi of Object.keys(config.aois)) {
    const data = new URL('data/' + aoi + '/',base);
    const tile = await fetch(new URL('tile.json',data)).then(response => response.json());
    const descriptor = await fetch(new URL('source-grid.json',data)).then(response => response.json());
    const bytes = await fetch(new URL(descriptor.file,data)).then(response => response.arrayBuffer());
    assert.equal(createHash('sha256').update(new Uint8Array(bytes)).digest('hex'),tile.terrain_geometry.grid_sha256);
    assert.equal(bytes.byteLength,descriptor.bytes);
    const start = requested.length;
    await page.goto(new URL('?aoi=' + aoi,base).href);
    await settled(page);
    assert.ok(!requested.slice(start).some(url => url.includes('source-grid')));
    await page.locator('.wb-scene-items > summary').click();
    const selected = page.getByRole('list',{name:'Selectable features'}).getByRole('button').first();
    await selected.click();
    const selection = new URL(page.url()).searchParams.get('item');
    await page.getByText('Terrain cross-section',{exact:true}).click();
    await page.getByRole('button',{name:'Analyze terrain',exact:true}).waitFor();
    await page.getByRole('button',{name:'Use selected feature as start',exact:true}).click();
    const x = Number(await field(page,'Start East X (m)').inputValue());
    const z = Number(await field(page,'Start South Z (m)').inputValue());
    const y = Number(await field(page,'Start Elevation Y (m)').inputValue());
    assert.ok(x > 0 && z > 0 && y > tile.height.min && y < tile.height.max);
    await enterCoordinate(page,'Start Elevation Y (m)',5000);
    await enterCoordinate(page,'End East X (m)',x < 10190 ? x + 50 : x - 50);
    await enterCoordinate(page,'End South Z (m)',z);
    await enterCoordinate(page,'End Elevation Y (m)',5000);
    await page.getByRole('button',{name:'Analyze terrain',exact:true}).press('Enter');
    await page.getByText('Terrain-only result · clear',{exact:true}).waitFor();
    await page.getByText('Source vertical uncertainty unknown.',{exact:true}).waitFor();
    await page.getByText(/m source elevation/).first().waitFor();
    const first = await page.getByText(/m along path.*source elevation/).allTextContents();
    const steps = first.map(text => Number(text.split(' ')[0]));
    assert.ok(steps.slice(1).every((value,i) => value - steps[i] <= 5.01));
    assert.equal(new URL(page.url()).searchParams.get('item'),selection);
    await enterCoordinate(page,'End East X (m)',-15);
    await page.getByRole('button',{name:'Analyze terrain',exact:true}).press('Enter');
    await page.getByText('An endpoint is outside source coverage.',{exact:true}).waitFor();
  }
  // Keep the desktop checks and tampered-grid case on the same page, but
  // release its software-rendered scene while the separate Gecko touch profile runs.
  if (hostedFirefox) await page.goto('about:blank');
  const coarse = browserName === 'firefox' && process.env.EXPERIENCE_STABLE === '1'
    ? await launchStableBrowser(browserName,{software:true,coarse:true}) : browser;
  try {
    const touch = await coarse.newPage({viewport:{width:390,height:844},hasTouch:true});
    try {
      touch.on('pageerror',error => errors.push(error.message));
      await touch.goto(new URL('?profile=mobile_ar',base).href,{waitUntil:'domcontentloaded'});
      await settled(touch,hostedFirefox ? 65000 : 30000);
      await touch.getByRole('button',{name:'Show features',exact:true}).tap();
      await touch.locator('.wb-scene-items > summary').tap();
      await touch.getByRole('list',{name:'Selectable features'}).getByRole('button').first().tap();
      const selected = new URL(touch.url()).searchParams.get('item');
      await touch.getByText('Terrain cross-section',{exact:true}).tap();
      const analysis = touch.getByRole('button',{name:'Analyze terrain',exact:true});
      await touch.getByRole('button',{name:'Use selected feature as start',exact:true}).tap();
      const x = Number(await field(touch,'Start East X (m)').inputValue());
      const z = Number(await field(touch,'Start South Z (m)').inputValue());
      assert.ok(x > 0 && z > 0);
      await enterCoordinate(touch,'Start Elevation Y (m)',5000,{touch:true});
      await enterCoordinate(touch,'End East X (m)',x < 10190 ? x + 50 : x - 50,{touch:true});
      await enterCoordinate(touch,'End South Z (m)',z,{touch:true});
      await enterCoordinate(touch,'End Elevation Y (m)',5000,{touch:true});
      await analysis.tap();
      await touch.getByText('Terrain-only result · clear',{exact:true}).waitFor();
      await touch.getByText('Source vertical uncertainty unknown.',{exact:true}).waitFor();
      await enterCoordinate(touch,'End East X (m)',-15,{touch:true});
      await analysis.tap();
      await touch.getByText('An endpoint is outside source coverage.',{exact:true}).waitFor();
      await touch.getByRole('button',{name:'Hide features',exact:true}).tap();
      await touch.getByRole('button',{name:/^Inspect selected feature:/}).waitFor();
      assert.equal(new URL(touch.url()).searchParams.get('item'),selected);
    } finally {await touch.close();}
  } finally {if (coarse!==browser) await coarse.close();}
  await page.route('**/source-grid.npy',route => route.fulfill({body:Buffer.from('tampered')}));
  await page.goto(base.href);
  await page.waitForFunction(() => window.tilepipe?.frameSurface?.coverage === 'settled');
  await page.getByText('Terrain cross-section',{exact:true}).click();
  await page.getByText('Source grid unavailable',{exact:true}).waitFor();
  assert.equal(await page.getByRole('button',{name:'Analyze terrain',exact:true}).isDisabled(),true);
  assert.deepEqual(errors,[]);
  console.log('PASS keyboard and touch cross-sections, both canonical grids, local stations, lazy checksums and closure');
} finally {await browser.close();}
