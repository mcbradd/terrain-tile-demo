import assert from 'node:assert/strict';
import {launchBrowser} from './verification_browser.mjs';

const base = new URL(process.argv[2] ?? 'http://127.0.0.1:8293/');
const browser = await launchBrowser('chromium',{software:true});
if (!browser) throw new Error('Required Chromium browser unavailable');
try {
  const noGraphics = await browser.newPage();
  await noGraphics.addInitScript(() => {
    const original = WebGL2RenderingContext.prototype.getExtension;
    WebGL2RenderingContext.prototype.getExtension = function (name) {
      return name === 'EXT_color_buffer_float' ? null : original.call(this,name);
    };
  });
  await noGraphics.goto(base.href);
  await noGraphics.getByRole('heading',{name:'Interactive terrain unavailable'}).waitFor();
  const poster = noGraphics.getByRole('img',{name:/Still view of USGS terrain/});
  await poster.waitFor();
  assert.ok(await poster.evaluate(image => image.complete && image.naturalWidth > 0));
  assert.equal(await noGraphics.locator('canvas').count(),0);
  const technical = noGraphics.getByRole('link',{name:'Read technical evidence'});
  const report = new URL(await technical.getAttribute('href'));
  assert.ok(report.pathname.startsWith(new URL('report/',base).pathname));
  assert.equal((await fetch(report)).ok,true);

  const page = await browser.newPage({viewport:{width:1366,height:768}});
  const errors = [];
  page.on('pageerror',error => errors.push(error.message));
  let fail = true;
  let startupRequests = 0;
  await page.route('**/startup.json',async route => {
    startupRequests++;
    if (fail) await route.fulfill({status:503,body:'Fixture failure'});
    else await route.continue();
  });
  await page.goto(base.href);
  const retry = page.getByRole('button',{name:'Retry terrain'});
  for (let i = 0; i < 10; i += 1) {
    await retry.waitFor();
    assert.equal(await page.locator('canvas#view').count(),1);
    assert.equal(startupRequests,i+1);
    if (i === 9) fail = false;
    await retry.click();
    await page.waitForFunction(previous => window.tilepipe.workbench.getState().contextRequest.generation > previous,i+1);
    await page.waitForFunction(() => window.tilepipe.workbench.getState().contextRequest.status !== 'loading');
  }
  await page.waitForFunction(() => window.tilepipe?.frameSurface?.coverage === 'settled');
  assert.equal(startupRequests,11);
  const state = await page.evaluate(() => {
    const v = window.tilepipe;
    const focus = document.querySelector('canvas');
    focus.focus();
    const original = {id:v.activeSurfaceId,profile:v.profile,route:location.href};
    const extension = v.renderer.getContext().getExtension('WEBGL_lose_context');
    if (!extension) return null;
    extension.loseContext();
    return original;
  });
  assert.ok(state,'required forced-context-loss extension unavailable');
  await page.getByRole('heading',{name:'Graphics interrupted'}).waitFor();
  await page.getByRole('button',{name:'Retry graphics'}).click();
  await page.locator('#workbench').waitFor();
  const restored = await page.evaluate(() => {
    const v = window.tilepipe;
    return {id:v.activeSurfaceId,profile:v.profile,route:location.href,focused:document.activeElement.id};
  });
  assert.deepEqual(restored,{...state,focused:'view'});
  assert.equal(await page.locator('canvas#view').count(),1);
  assert.deepEqual(errors,[]);
  console.log('PASS usable WebGL fallback, ten distinct terrain retries and real graphics loss recovery');
} finally {await browser.close();}
