import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {launchBrowser} from './verification_browser.mjs';

const base = new URL(process.argv[2] ?? 'http://127.0.0.1:8293/');
const browser = await launchBrowser(process.env.EXPERIENCE_BROWSER ?? 'chromium',{software:true});
if (!browser) throw new Error('Required Chromium browser unavailable');
try {
  // Functional export/privacy coverage: retain desktop CSS geometry at a smaller
  // software drawing buffer. This export is explicitly not reference-qualified.
  const page = await browser.newPage({viewport:{width:1280,height:720},deviceScaleFactor:0.5,acceptDownloads:true});
  const config = await (await page.request.get(new URL('config.json',base).href)).json();
  const releaseResponse = await page.request.get(new URL('release-info.json',base).href);
  assert.ok(releaseResponse.ok() || releaseResponse.status() === 404);
  const releaseInfo = releaseResponse.ok() ? await releaseResponse.json() : null;
  const errors = [];
  const network = [];
  const manifestRequests = () => network.filter(row => row.url.endsWith('/content-manifest.json')).length;
  page.on('pageerror',error => errors.push(error.message));
  page.on('request',request => network.push({url:request.url(),method:request.method(),data:request.postData()}));
  await page.goto(base.href);
  await page.waitForFunction(() => window.tilepipe?.frameSurface?.coverage === 'settled');
  await page.getByLabel('Content budget').selectOption('mobile_ar');
  await page.waitForFunction(() => window.tilepipe?.frameSurface?.coverage === 'settled' &&
    window.tilepipe.profile === 'mobile_ar' && window.tilepipe.workbench.getState().contextRequest.status === 'ready');
  assert.equal(manifestRequests(),0);
  await page.getByRole('button',{name:'Evidence',exact:true}).click();
  if (config.evidence) {
    await page.locator('#release-status button[aria-busy="true"]').waitFor({state:'detached'});
    if (releaseInfo) await page.locator('#release-status .wb-full-hash').first().waitFor({state:'attached'});
  }
  // Evidence may legitimately read release identity. Merely opening the local
  // benchmark must add no benchmark lookup or start any renderer capture.
  const beforeOpen = manifestRequests();
  if (!config.evidence) assert.equal(beforeOpen,0);
  const open = page.getByRole('button',{name:'Run and export a local benchmark'});
  await open.click();
  const panel = page.getByRole('region',{name:'Local benchmark'});
  const state = await page.evaluate(() => ({active:window.tilepipe.activeSurfaceId,session:!!window.tilepipe.gpuTimer,
    resources:!!window.tilepipe.resourceCapture,route:location.href}));
  assert.equal(state.session,false);
  assert.equal(state.resources,false);
  assert.equal(manifestRequests(),beforeOpen);
  const start = panel.getByRole('button',{name:'Start capture'});
  await start.click();
  await panel.getByRole('button',{name:'Cancel capture'}).click();
  await panel.getByText('Local capture canceled',{exact:true}).waitFor();
  assert.equal(await start.evaluate(el => document.activeElement === el),true);
  assert.equal(await page.evaluate(() => !!window.tilepipe.gpuTimer || !!window.tilepipe.resourceCapture),false);
  const beforeSuccessfulStart = manifestRequests();
  await Promise.all([
    page.waitForRequest(request => new URL(request.url()).pathname.endsWith('/content-manifest.json')),
    start.click(),
  ]);
  await panel.getByText('Local capture ready',{exact:true}).waitFor({timeout:90000});
  if (!config.evidence || releaseInfo) assert.equal(manifestRequests(),beforeSuccessfulStart + 1);
  else assert.ok(manifestRequests() >= beforeSuccessfulStart + 1,
    'preassembly Evidence may retry its unavailable release context after the explicit capture');
  const download = page.waitForEvent('download');
  await panel.getByRole('button',{name:'Download local JSON'}).click();
  const artifact = await download;
  const data = JSON.parse(await readFile(await artifact.path(),'utf8'));
  assert.equal(artifact.suggestedFilename(),'terrain-visitor-benchmark.json');
  assert.equal(data.scope,'visitor-local');
  assert.equal(data.referenceQualified,false);
  assert.equal(data.surface.active_surface_id,state.active);
  assert.ok(data.contentId === null || /^[a-f0-9]{64}$/.test(data.contentId));
  if (releaseInfo) assert.equal(data.contentId,releaseInfo.contentId);
  assert.equal(data.capture.trace.warmupFrames,60);
  assert.equal(data.capture.trace.frames.length,600);
  assert.equal(data.capture.samples.length,600);
  assert.equal(data.capture.trace.schedule.length,600);
  assert.ok(data.capture.trace.frames.every(row => row.intervalMs > 0 && typeof row.gpuStatus === 'string'));
  assert.ok(data.capture.samples.every(row => row.whole.calls > 0 && row.resourceCounts !== null));
  assert.ok(data.resources.counts.renderTargets > 0);
  assert.ok(data.environment.viewport.width >= data.environment.drawingBuffer.width);
  assert.equal(typeof data.environment.gpuTimerSupported,'boolean');
  assert.ok(data.environment.browser.length > 0 && data.environment.renderer.length > 0);
  assert.equal(network.some(row => row.method !== 'GET' || row.data),false);
  assert.equal(await page.evaluate(() => location.href),state.route);
  await panel.getByRole('button',{name:'Close benchmark'}).click();
  assert.equal(await open.evaluate(el => document.activeElement === el),true);
  await open.click();
  await start.click();
  const alternate = await page.getByLabel('Place',{exact:true}).locator('option').nth(1).getAttribute('value');
  await page.getByLabel('Place',{exact:true}).selectOption(alternate);
  await panel.getByText('Scene context changed during capture.',{exact:true}).waitFor();
  assert.equal(await page.evaluate(() => !!window.tilepipe.gpuTimer || !!window.tilepipe.resourceCapture),false);
  assert.equal((await page.evaluate(() => window.tilepipe.workbench.getState())).aoi,alternate);
  assert.deepEqual(errors,[]);
  console.log('PASS explicit visitor capture, 60/600 frames, local export, GPU status, context abort and focus');
} finally {await browser.close();}
