import assert from 'node:assert/strict';
import {pathToFileURL} from 'node:url';
import {launchBrowser} from './verification_browser.mjs';

export async function checkRecovery(browser,base) {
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
  let alternate;
  let holdAlternate;
  await page.route('**/startup.json',async route => {
    if (holdAlternate && route.request().url() === alternate) return holdAlternate(route);
    startupRequests++;
    if (fail) await route.fulfill({status:503,body:'Fixture failure'});
    else await route.continue();
  });
  await page.goto(new URL('?profile=mobile_ar',base).href);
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

  const loadedAoi = await page.evaluate(() => window.tilepipe.workbench.getState().aoi);
  const config = await fetch(new URL('config.json',base)).then(response => response.json());
  const other = Object.keys(config.aois).find(aoi => aoi !== loadedAoi);
  assert.ok(other);
  alternate = new URL('data/'+other+'/startup.json',base).href;
  let started = 0;
  for (let cycle = 0; cycle < 10; cycle++) {
    let arrive,release;
    const requested = new Promise(resolve => {arrive=resolve;});
    const permit = new Promise(resolve => {release=resolve;});
    holdAlternate = async route => {
      started++;
      arrive();
      await permit;
      await route.continue().catch(() => {});
    };
    try {
      await page.getByLabel('Place',{exact:true}).selectOption(other);
      await Promise.race([requested,page.waitForTimeout(4000).then(() => {throw new Error('Expected held alternate startup request');})]);
      const aborted = page.waitForEvent('requestfailed',{predicate:request => request.url() === alternate,timeout:5000});
      await page.goBack();
      release();
      await aborted;
      await page.waitForFunction(aoi => {
        const state = window.tilepipe.workbench.getState();
        return state.aoi === aoi && state.renderedContext?.aoi === aoi &&
          state.contextRequest.status === 'ready' && state.renderedContext.coverage === 'settled';
      },loadedAoi,{timeout:10000});
      assert.equal(await page.locator('canvas#view').count(),1);
      assert.equal(started,cycle+1);
    } finally {
      release();
      holdAlternate = null;
    }
  }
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
  await page.close();
  await noGraphics.close();
  return {R01:{graphicsFallback:true,actualWebGLContextLoss:true,restoredFocus:true},
    R02:{retryGenerations:10,cancelBackCycles:10,peakCanvases:1,heldAlternateRequests:started}};
}

async function main() {
  const base = new URL(process.argv[2] ?? 'http://127.0.0.1:8293/');
  const browser = await launchBrowser(process.env.EXPERIENCE_BROWSER ?? 'chromium',{software:true});
  if (!browser) throw new Error('Required browser unavailable');
  try {
    await checkRecovery(browser,base);
    console.log('PASS WebGL fallback, context restoration, ten retries and ten cancellation/Back cycles');
  } finally {await browser.close();}
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
