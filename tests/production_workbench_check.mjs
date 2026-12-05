import assert from 'node:assert/strict';
import {launchBrowser} from './verification_browser.mjs';

const base = new URL(process.argv[2] ?? 'http://127.0.0.1:8293/');
const browser = await launchBrowser('chromium', {software:true});
if (!browser) throw new Error('Required Chromium browser unavailable');

try {
  const config = await fetch(new URL('config.json',base)).then(response => response.json());
  const places = Object.keys(config.aois);
  assert.ok(places.length >= 2);
  const page = await browser.newPage({viewport:{width:1366,height:768}});
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => {
    const url = new URL(request.url());
    if (url.protocol !== 'data:' && url.protocol !== 'blob:' &&
        (url.origin !== base.origin || !url.pathname.startsWith(base.pathname))) errors.push('Request left project: ' + url);
  });
  const rendered = () => page.evaluate(() => window.tilepipe.workbench.getState().renderedContext);
  const surface = ({aoi,contentProfile,generation,activeSurfaceId,coverage}) => ({aoi,contentProfile,generation,activeSurfaceId,coverage});
  const settled = () => page.waitForFunction(() => {
    const state = window.tilepipe?.workbench?.getState();
    return state?.contextRequest.status === 'ready' && state.renderedContext.coverage === 'settled';
  });
  const route = (name) => page.getByRole('navigation',{name:'Workbench'}).getByRole('button',{name,exact:true});
  await page.goto(base.href);
  await settled();
  await page.getByRole('button',{name:/^Quality · /}).waitFor({timeout:5000});
  await page.locator('.wb-status-resources').getByText(/triangles/).waitFor({timeout:5000});
  const original = await rendered();
  await page.getByLabel('Display preview').selectOption('optical-additive');
  await page.getByLabel('Checkerboard backdrop').selectOption('bright');
  // Late replay metadata increments the render version without replacing the surface.
  assert.deepEqual(surface(await rendered()),surface(original));
  assert.equal(await page.evaluate(() => window.tilepipe.look),'additive');
  await page.getByLabel('Display preview').selectOption('flat-opaque');
  await page.getByRole('button',{name:'Fit',exact:true}).click();
  const initialCamera = await page.evaluate(() => window.tilepipe.camera.position.toArray());
  await page.getByRole('radio',{name:'Top'}).check();
  assert.notDeepEqual(await page.evaluate(() => window.tilepipe.camera.position.toArray()),initialCamera);
  await page.getByRole('radio',{name:'Perspective'}).check();
  await page.getByRole('button',{name:'North-up'}).click();
  await page.getByLabel('Content budget').selectOption('mobile_ar');
  await settled();
  assert.equal((await rendered()).contentProfile,'mobile_ar');

  const alternate = places.find(place => place !== original.aoi);
  await page.getByLabel('Place',{exact:true}).selectOption(alternate);
  await settled();
  assert.equal((await rendered()).aoi,alternate);
  const sceneItems = page.locator('.wb-scene-items');
  assert.equal(await sceneItems.getAttribute('open'),null);
  await sceneItems.locator('summary').click();
  const feature = page.getByRole('list',{name:'Selectable features'}).getByRole('button').first();
  await feature.click();
  const selection = new URL(page.url()).searchParams.get('item');
  assert.ok(selection);
  const selected = page.getByRole('button',{name:/Inspect selected feature:/});
  const annotation = page.locator('.wb-annotation-anchor');
  const anchorDot = annotation.locator('.wb-annotation-dot');
  await selected.waitFor();
  await page.getByLabel('Display preview').selectOption('optical-additive');
  await page.getByLabel('Checkerboard backdrop').selectOption('bright');
  const dim = page.getByRole('button',{name:'Use dim backdrop'});
  await dim.waitFor();
  await page.getByRole('radio',{name:'Top'}).check();
  await anchorDot.waitFor();
  assert.equal(await annotation.getAttribute('data-position'),'in-view');
  assert.equal(await annotation.locator('.wb-annotation-label').evaluate(label=>getComputedStyle(label).backgroundColor),'rgba(0, 0, 0, 0)');
  assert.equal(await annotation.locator('.wb-annotation-leader').evaluate(leader=>getComputedStyle(leader).color),'rgb(255, 255, 255)');
  await page.getByLabel('Checkerboard backdrop').selectOption('high-contrast');
  await dim.click();
  assert.equal(await page.getByLabel('Checkerboard backdrop').inputValue(),'dim');
  assert.equal(await dim.isVisible(),false);
  assert.equal(await selected.evaluate(node=>node === document.activeElement),true);
  await page.getByLabel('Entities',{exact:true}).uncheck();
  assert.equal(await annotation.getAttribute('data-position'),'hidden');
  assert.equal(await selected.isVisible(),true);
  await page.getByLabel('Entities',{exact:true}).check();
  await anchorDot.waitFor();
  await page.getByRole('radio',{name:'Perspective'}).check();
  // The selected pivot intentionally eases for 1120 ms. Observe its settled
  // target before checking that subsequent orbit/zoom/pan leave it exact.
  await page.evaluate(() => new Promise(resolve => {
    const earliest = performance.now() + 1120;
    let previous, stable = 0;
    function sample(now) {
      const target = JSON.stringify(window.tilepipe.controls.target.toArray());
      stable = target === previous ? stable + 1 : 0;
      previous = target;
      if (now >= earliest && stable >= 2) resolve();
      else requestAnimationFrame(sample);
    }
    requestAnimationFrame(sample);
  }));
  const selectedPivot = await page.evaluate(() => window.tilepipe.controls.target.toArray());
  assert.equal(await page.evaluate(() => window.tilepipe.controls.enablePan),false);
  await page.locator('canvas#view').focus();
  for (let i=0;i<18;i++) await page.keyboard.press('+');
  const beforeOrbit = await page.evaluate(() => window.tilepipe.camera.position.toArray());
  for (let i=0;i<24;i++) await page.keyboard.press('ArrowLeft');
  assert.notDeepEqual(await page.evaluate(() => window.tilepipe.camera.position.toArray()),beforeOrbit);
  // Selection deliberately locks orbit and zoom to the selected feature; panning cannot displace it.
  assert.equal(await annotation.getAttribute('data-position'),'in-view');
  assert.equal(await anchorDot.isVisible(),true);
  assert.deepEqual(await page.evaluate(() => window.tilepipe.controls.target.toArray()),selectedPivot);
  await page.keyboard.press('Shift+ArrowRight');
  assert.deepEqual(await page.evaluate(() => window.tilepipe.controls.target.toArray()),selectedPivot);
  assert.equal(await annotation.getAttribute('data-position'),'in-view');
  await page.getByRole('button',{name:'Fit',exact:true}).click();
  await anchorDot.waitFor();
  assert.deepEqual(await page.evaluate(() => window.tilepipe.controls.target.toArray()),selectedPivot);
  await selected.press('Enter');
  assert.equal(await page.locator('.wb-selection h3').evaluate(node=>node === document.activeElement),true);
  assert.equal(new URL(page.url()).searchParams.get('item'),selection);
  await route('Assets').click();
  await page.getByRole('button',{name:'Back to assets',exact:true}).waitFor();
  const assets = new URL(page.url());
  assert.equal(assets.pathname,new URL('library/',base).pathname);
  assert.equal(assets.searchParams.get('item'),selection);
  await page.reload();
  await settled();
  await page.getByRole('button',{name:'Back to assets',exact:true}).waitFor();
  assert.equal(new URL(page.url()).searchParams.get('item'),selection);
  await route('Evidence').click();
  await page.getByRole('heading',{name:'Evidence',exact:true}).waitFor();
  assert.equal(new URL(page.url()).pathname,new URL('report/',base).pathname);
  const report = page.getByRole('link',{name:'Full report',exact:true});
  assert.equal(new URL(await report.getAttribute('href')).pathname,new URL(config.reports[alternate],base).pathname);
  await page.goBack();
  await page.getByRole('button',{name:'Back to assets',exact:true}).waitFor();
  assert.equal((await rendered()).aoi,alternate);
  assert.equal(new URL(page.url()).searchParams.get('item'),selection);

  await page.setViewportSize({width:390,height:700});
  await page.goto(new URL('report/?' + new URLSearchParams({aoi:alternate,profile:'mobile_ar',item:selection}),base).href);
  await page.getByRole('heading',{name:'Evidence',exact:true}).waitFor();
  assert.equal(await page.locator('#workbench').getAttribute('data-layout'),'phone');
  await route('Scene').click();
  await settled();
  assert.equal(await page.locator('#workbench').getAttribute('data-detail'),'sheet');
  await selected.waitFor();
  assert.ok((await page.locator('canvas#view').boundingBox()).height >= 700 * 0.5);
  await page.getByRole('button',{name:'Show features',exact:true}).click();
  assert.equal(await page.locator('#workbench').getAttribute('data-detail-visible'),'true');
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('#workbench').getAttribute('data-detail-visible'),'false');
  assert.equal(await page.evaluate(() => document.activeElement.textContent),'Show features');
  assert.deepEqual(errors,[]);
  console.log('PASS production workbench, canonical routes, actual renderer, context switching and mobile detail');
} finally {
  await browser.close();
}
