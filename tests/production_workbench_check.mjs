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
  const settled = () => page.waitForFunction(() => {
    const state = window.tilepipe?.workbench?.getState();
    return state?.contextRequest.status === 'ready' && state.renderedContext.coverage === 'settled';
  });
  const route = (name) => page.getByRole('navigation',{name:'Workbench'}).getByRole('button',{name,exact:true});
  await page.goto(base.href);
  await settled();
  const original = await rendered();
  await page.getByLabel('Display preview').selectOption('optical-additive');
  await page.getByLabel('Illustration backdrop').selectOption('bright');
  assert.deepEqual(await rendered(),original);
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
  const feature = page.getByRole('list',{name:'Selectable features'}).getByRole('button').first();
  await feature.click();
  const selection = new URL(page.url()).searchParams.get('item');
  assert.ok(selection);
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
  await page.goto(new URL('report/?aoi=' + alternate + '&profile=mobile_ar',base).href);
  await page.getByRole('heading',{name:'Evidence',exact:true}).waitFor();
  assert.equal(await page.locator('#workbench').getAttribute('data-layout'),'phone');
  await route('Scene').click();
  await settled();
  assert.equal(await page.locator('#workbench').getAttribute('data-detail'),'sheet');
  await page.getByRole('button',{name:'Layers',exact:true}).click();
  assert.equal(await page.locator('#workbench').getAttribute('data-detail-visible'),'true');
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('#workbench').getAttribute('data-detail-visible'),'false');
  assert.equal(await page.evaluate(() => document.activeElement.textContent),'Layers');
  assert.deepEqual(errors,[]);
  console.log('PASS production workbench, canonical routes, actual renderer, context switching and mobile detail');
} finally {
  await browser.close();
}
