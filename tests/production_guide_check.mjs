import assert from 'node:assert/strict';
import {launchBrowser} from './verification_browser.mjs';

const base = new URL(process.argv[2] ?? 'http://127.0.0.1:8293/');
const browser = await launchBrowser('chromium',{software:true});
if (!browser) throw new Error('Required Chromium browser unavailable');
try {
  const config = await fetch(new URL('config.json',base)).then(response => response.json());
  const page = await browser.newPage({viewport:{width:1440,height:900},reducedMotion:'reduce'});
  const requests = [];
  const errors = [];
  page.on('request',request => requests.push(request.url()));
  page.on('pageerror',error => errors.push(error.message));
  await page.goto(base.href);
  // Renderer coverage can settle before the workbench accepts its surface and canonicalizes the URL.
  await page.waitForFunction(() => {
    const state = window.tilepipe?.workbench?.getState();
    const params = new URL(location.href).searchParams;
    return state?.contextRequest.status === 'ready' && state.renderedContext?.coverage === 'settled' &&
      params.get('aoi') === state.aoi && params.get('profile') === state.contentProfile;
  });
  const snapshot = await page.evaluate(() => ({camera:window.tilepipe.camera.position.toArray(),
    route:location.href,state:window.tilepipe.workbench.getState()}));
  const entry = page.getByRole('button',{name:'Guide',exact:true});
  const guide = page.locator('#wb-guide-panel');
  assert.equal(await guide.isVisible(), false);
  await entry.focus();
  await page.keyboard.press('Enter');
  await guide.getByRole('button',{name:'30-second overview'}).click();
  await guide.getByRole('heading',{name:'Terrain and provenance'}).waitFor();
  await guide.getByRole('button',{name:'Pause',exact:true}).click();
  await guide.getByText('Paused',{exact:true}).waitFor();
  await guide.getByRole('button',{name:'Next',exact:true}).click();
  await guide.getByRole('button',{name:'Open portable generator'}).click();
  await page.getByRole('tab',{name:'Material',exact:true}).waitFor();
  assert.equal(new URL(page.url()).pathname,base.pathname);
  await guide.getByRole('button',{name:'Next',exact:true}).click();
  await guide.getByRole('button',{name:'Open portable validation'}).click();
  await page.getByRole('tab',{name:'Evidence',exact:true,selected:true}).waitFor();
  await guide.getByRole('button',{name:'Exit guide'}).click();
  assert.equal(await guide.isVisible(),false);
  assert.equal(await entry.evaluate(el => document.activeElement===el),true);
  const restored = await page.evaluate(() => ({camera:window.tilepipe.camera.position.toArray(),
    route:location.href,state:window.tilepipe.workbench.getState()}));
  assert.deepEqual(restored.camera,snapshot.camera);
  assert.equal(restored.route,snapshot.route);
  assert.equal(restored.state.taskRoute,snapshot.state.taskRoute);
  assert.equal(restored.state.renderedContext.activeSurfaceId,snapshot.state.renderedContext.activeSurfaceId);
  assert.equal(restored.state.selectedItem,snapshot.state.selectedItem);

  await entry.click();
  await guide.getByRole('button',{name:'3-minute workflow'}).click();
  await guide.getByRole('button',{name:'Pause',exact:true}).click();
  for (let i = 0; i < 4; i += 1) await guide.getByRole('button',{name:'Next',exact:true}).click();
  await guide.getByRole('heading',{name:'Revision and checkout'}).waitFor();
  await guide.getByRole('button',{name:'Asset revision history',exact:true}).click();
  await page.waitForFunction(() => document.activeElement.textContent === 'Asset revision history');
  await guide.getByRole('button',{name:'Perforce workflow',exact:true}).click();
  await page.waitForFunction(() => document.activeElement.textContent === 'Perforce workflow');
  await page.getByLabel('Place',{exact:true}).selectOption(Object.keys(config.aois).find(aoi => aoi !== config.aoi));
  await guide.waitFor({state:'hidden'});
  await page.getByText('New place selected. Guide ended.',{exact:true}).waitFor();
  assert.equal(await entry.getAttribute('aria-expanded'),'false');

  const route = await page.goto(new URL('walkthrough/?aoi=' + config.aoi,base).href);
  assert.equal(route.status(),200);
  await page.getByText('Current walkthrough unavailable.',{exact:false}).waitFor();
  const mediaBack = page.getByRole('link',{name:'Back to evidence'});
  assert.equal(new URL(await mediaBack.getAttribute('href')).pathname,new URL('report/',base).pathname);
  assert.equal(requests.some(url => url.endsWith('/media/walkthrough.mp4')),false);
  await mediaBack.click();
  await page.getByRole('heading',{name:'Evidence',exact:true}).waitFor();
  assert.deepEqual(errors,[]);
  console.log('PASS on-demand guide, generator validation and workflow entries, exact Scene return, and unavailable media');
} finally {await browser.close();}
