import assert from 'node:assert/strict';
import {pathToFileURL} from 'node:url';
import {launchBrowser} from './verification_browser.mjs';

async function checkPageLifecycle(page,base,other) {
  const nav = page.getByRole('navigation',{name:'Workbench'});
  const open = name => nav.getByRole('button',{name,exact:true}).press('Enter');
  const frames = () => page.evaluate(() => new Promise(resolve => {
    const count = () => window.tilepipe.renderer.info.render.frame;
    const before = count();
    let remaining = 8;
    function sample() {
      if (--remaining > 0) requestAnimationFrame(sample);
      else resolve(count()-before);
    }
    requestAnimationFrame(sample);
  }));
  const visibleSceneRenders = await frames();
  assert.ok(visibleSceneRenders > 0,'ordinary visible Scene submits rendered frames');
  const rendered = page.locator('.wb-evidence-current');
  await open('Evidence');
  await rendered.getByText(/Calculated focal-depth bound/).waitFor();
  const idleEvidenceRenders = await frames();
  assert.equal(idleEvidenceRenders,0,'settled hidden Scene does not submit draws on Evidence');
  const oldSurface = await page.evaluate(() => window.tilepipe.frameSurface.id);
  await page.getByLabel('Place',{exact:true}).selectOption(other);
  await page.waitForFunction(id => {
    const viewer = window.tilepipe;
    const current = viewer.workbench.getState();
    return current.aoi === id && current.renderedContext?.aoi === id &&
      current.contextRequest.status === 'ready' && current.renderedContext.coverage === 'settled' &&
      viewer.frameSurface?.id === current.renderedContext.activeSurfaceId &&
      current.evidenceState?.activeSurfaceId === viewer.frameSurface.id && !!current.evidenceState?.resources;
  },other);
  const nextSurface = await page.evaluate(() => window.tilepipe.frameSurface.id);
  assert.notEqual(nextSurface,oldSurface);
  assert.match(await rendered.textContent(),new RegExp(nextSurface));
  const evidenceRendersAfterCommit = await frames();
  assert.equal(evidenceRendersAfterCommit,0,'the replacement publishes its exact receipt, then stops hidden draws');

  await open('Assets');
  await page.getByRole('button',{name:/Inspect.*generator/i}).press('Enter');
  const studio = page.locator('.wb-studio-canvas');
  await page.waitForFunction(() => !!document.querySelector('.wb-studio-canvas')?.dataset.lod);
  const idleTerrainRendersInStudio = await frames();
  assert.equal(idleTerrainRendersInStudio,0,'Studio rendering does not also draw the hidden terrain');
  await page.getByLabel('LOD',{exact:true}).selectOption('2');
  await page.waitForFunction(() => document.querySelector('.wb-studio-canvas')?.dataset.lod === '2');
  const dropped = await studio.evaluate(canvas => {
    const extension = canvas.getContext('webgl2').getExtension('WEBGL_lose_context');
    if (!extension) return false;
    window.studioRecoveryTest = extension;
    extension.loseContext();
    return true;
  });
  assert.equal(dropped,true,'Studio graphics loss must exercise the actual browser context');
  await page.getByText(/Turntable graphics interrupted/).waitFor();
  const still = page.getByRole('img',{name:/generator.*still preview/i});
  await still.waitFor();
  assert.ok(await still.evaluate(image => image.complete && image.naturalWidth>0));
  assert.equal(await page.getByLabel('LOD',{exact:true}).isDisabled(),true);
  await page.evaluate(() => {window.studioRecoveryTest.restoreContext();delete window.studioRecoveryTest;});
  await studio.waitFor();
  await page.getByText('Showing LOD 2',{exact:true}).waitFor();
  assert.equal(await page.getByLabel('LOD',{exact:true}).inputValue(),'2');
  assert.equal(await still.count(),0);

  // Inject just the BFCache lifecycle branch. Ordinary Back below is a real browser navigation.
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide',{persisted:true})));
  await studio.waitFor();
  assert.equal(await page.getByLabel('LOD',{exact:true}).inputValue(),'2');
  await open('Scene');
  const resumedSceneRenders = await frames();
  assert.ok(resumedSceneRenders > 0,'return to visible Scene resumes submits');
  const context = await page.evaluate(() => ({
    aoi:window.tilepipe.workbench.getState().aoi,profile:window.tilepipe.workbench.getState().contentProfile,
  }));
  await open('Evidence');
  const report = page.getByRole('link',{name:'Full report',exact:true});
  const reportUrl = new URL(await report.getAttribute('href'));
  assert.equal(reportUrl.origin,base.origin);
  await page.evaluate(() => {
    window.addEventListener('pagehide',event => sessionStorage.setItem('workbench-lifecycle-fixture',JSON.stringify({
      persisted:event.persisted,liveCanvas:!!document.querySelector('#workbench #view'),
    })),{once:true});
  });
  await report.press('Enter');
  await page.waitForURL(reportUrl.href);
  const pagehide = await page.evaluate(() => JSON.parse(sessionStorage.getItem('workbench-lifecycle-fixture')));
  assert.ok(pagehide);
  assert.equal(pagehide.liveCanvas,pagehide.persisted,'discarded pages release their canvas and cached pages retain it');
  await page.goBack({waitUntil:'domcontentloaded'});
  await page.getByRole('heading',{name:'Evidence',exact:true}).waitFor();
  await page.waitForFunction(expected => {
    const state = window.tilepipe?.workbench?.getState();
    return state?.contextRequest.status === 'ready' && state.renderedContext.coverage === 'settled' &&
      state.aoi === expected.aoi && state.contentProfile === expected.profile;
  },context);
  await page.evaluate(() => sessionStorage.removeItem('workbench-lifecycle-fixture'));
  return {oldSurface,nextSurface,visibleSceneRenders,idleEvidenceRenders,evidenceRendersAfterCommit,idleTerrainRendersInStudio,
    resumedSceneRenders,studioRestoredLod:2,persistedLifecycleFixture:true,
    actualPagehidePersisted:pagehide.persisted,actualBackRestoredContext:true};
}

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
  await noGraphics.close();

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
  const lifecycle = await checkPageLifecycle(page,base,other);
  assert.deepEqual(errors,[]);
  await page.close();
  const phone = await browser.newPage({viewport:{width:390,height:844},hasTouch:true});
  try {
    await phone.goto(new URL('library/',base).href,{waitUntil:'domcontentloaded'});
    const search = phone.getByRole('searchbox',{name:'Search assets',exact:true});
    const lifecycleFilter = phone.getByLabel('Lifecycle',{exact:true});
    await search.waitFor();
    const [input,filter] = await Promise.all([search.boundingBox(),lifecycleFilter.boundingBox()]);
    assert.ok(input && filter && input.x+input.width+12<=filter.x+1,
      'the mobile asset search and Lifecycle filter keep their full gutter');
    lifecycle.phoneAssetFilterGap = filter.x-input.x-input.width;
  } finally {await phone.close();}
  return {R01:{graphicsFallback:true,actualWebGLContextLoss:true,restoredFocus:true},
    R02:{retryGenerations:10,cancelBackCycles:10,peakCanvases:1,heldAlternateRequests:started},lifecycle};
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
