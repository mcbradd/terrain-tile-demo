import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {launchBrowser} from './verification_browser.mjs';

const base = new URL(process.argv[2] ?? 'http://127.0.0.1:8293/');
const browser = await launchBrowser(process.env.EXPERIENCE_BROWSER ?? 'chromium',{software:true});
if (!browser) throw new Error('Required Chromium browser unavailable');
try {
  const config = await fetch(new URL('config.json',base)).then(response => response.json());
  const page = await browser.newPage({viewport:{width:1366,height:768}});
  const requested = [];
  const errors = [];
  page.on('request',request => requested.push(request.url()));
  page.on('pageerror',error => errors.push(error.message));
  const field = label => page.getByRole('spinbutton',{name:label,exact:true});
  async function enterCoordinate(label,value) {
    const input = field(label);
    // The Firefox driver can append to an existing number or drop its leading minus with fill().
    await input.press('ControlOrMeta+a');
    await input.pressSequentially(String(value));
    await input.press('Tab');
    assert.equal(await input.evaluate(control => control.valueAsNumber),value,label);
  }
  for (const aoi of Object.keys(config.aois)) {
    const data = new URL('data/' + aoi + '/',base);
    const tile = await fetch(new URL('tile.json',data)).then(response => response.json());
    const descriptor = await fetch(new URL('source-grid.json',data)).then(response => response.json());
    const bytes = await fetch(new URL(descriptor.file,data)).then(response => response.arrayBuffer());
    assert.equal(createHash('sha256').update(new Uint8Array(bytes)).digest('hex'),tile.terrain_geometry.grid_sha256);
    assert.equal(bytes.byteLength,descriptor.bytes);
    const start = requested.length;
    await page.goto(new URL('?aoi=' + aoi,base).href);
    await page.waitForFunction(() => window.tilepipe?.frameSurface?.coverage === 'settled');
    assert.ok(!requested.slice(start).some(url => url.includes('source-grid')));
    const selected = page.getByRole('list',{name:'Selectable features'}).getByRole('button').first();
    await selected.click();
    const selection = new URL(page.url()).searchParams.get('item');
    await page.getByText('Terrain cross-section',{exact:true}).click();
    await page.getByRole('button',{name:'Analyze terrain',exact:true}).waitFor();
    await page.getByRole('button',{name:'Use selected feature as start',exact:true}).click();
    const x = Number(await field('Start East X (m)').inputValue());
    const z = Number(await field('Start South Z (m)').inputValue());
    const y = Number(await field('Start Elevation Y (m)').inputValue());
    assert.ok(x > 0 && z > 0 && y > tile.height.min && y < tile.height.max);
    await enterCoordinate('Start Elevation Y (m)',5000);
    await enterCoordinate('End East X (m)',x < 10190 ? x + 50 : x - 50);
    await enterCoordinate('End South Z (m)',z);
    await enterCoordinate('End Elevation Y (m)',5000);
    await page.getByRole('button',{name:'Analyze terrain',exact:true}).click();
    await page.getByText('Terrain-only result · clear',{exact:true}).waitFor();
    await page.getByText('Source vertical uncertainty unknown.',{exact:true}).waitFor();
    await page.getByText(/m source elevation/).first().waitFor();
    const first = await page.getByText(/m along path.*source elevation/).allTextContents();
    const steps = first.map(text => Number(text.split(' ')[0]));
    assert.ok(steps.slice(1).every((value,i) => value - steps[i] <= 5.01));
    assert.equal(new URL(page.url()).searchParams.get('item'),selection);
    await enterCoordinate('End East X (m)',-15);
    await page.getByRole('button',{name:'Analyze terrain',exact:true}).click();
    await page.getByText('An endpoint is outside source coverage.',{exact:true}).waitFor();
  }
  await page.route('**/source-grid.npy',route => route.fulfill({body:Buffer.from('tampered')}));
  await page.goto(base.href);
  await page.waitForFunction(() => window.tilepipe?.frameSurface?.coverage === 'settled');
  await page.getByText('Terrain cross-section',{exact:true}).click();
  await page.getByText('Source grid unavailable',{exact:true}).waitFor();
  assert.equal(await page.getByRole('button',{name:'Analyze terrain',exact:true}).isDisabled(),true);
  assert.deepEqual(errors,[]);
  console.log('PASS real cross-sections use both canonical grids, local feature stations, lazy checksums and tile bounds');
} finally {await browser.close();}
