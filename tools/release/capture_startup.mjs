import {mkdir,readFile,realpath,writeFile} from 'node:fs/promises';
import {dirname,isAbsolute,relative,resolve,sep} from 'node:path';
import {parseArgs} from 'node:util';
import {chromium} from 'playwright';
import {REFERENCE_LAYOUT,deviceEvidence,displayEvidence} from '../capture/performance/reference_environment.mjs';
import {digest,inspectCandidate,projectBase,sha256} from './experience_identity.mjs';
import {STARTUP_AOIS,STARTUP_KIND,STARTUP_NETWORK,STARTUP_PROFILE,checkStartupCase,prePresentationBytes,
  requiredStartupFiles,startupContract} from './startup_observation.mjs';

function installProbe() {
  const trace = {visibilityChanges:[],feedbackMs:null};
  window.terrainStartupObservation = trace;
  document.addEventListener('visibilitychange',() => trace.visibilityChanges.push(document.visibilityState));
  function observeFeedback() {
    const status = document.querySelector('#startup [role="status"]');
    if (status?.getBoundingClientRect().height > 0 && getComputedStyle(status).visibility === 'visible') {
      trace.feedbackMs = performance.now();
      trace.feedbackText = status.textContent.trim();
    } else if (trace.frame === undefined) requestAnimationFrame(observeFeedback);
  }
  requestAnimationFrame(observeFeedback);
  window.addEventListener('terrain-surface-presented',() => {
    const view = window.tilepipe;
    const first = view.firstSurfaceFrame;
    const canvas = document.getElementById('view');
    const gl = view.renderer.getContext();
    const width = gl.drawingBufferWidth;
    const height = gl.drawingBufferHeight;
    const framebuffer = [];
    const data = new Uint8Array(4);
    for (const y of [.32,.46,.60]) for (const x of [.27,.38,.5,.62,.73]) {
      gl.readPixels(Math.floor(width*x),Math.floor(height*y),1,1,gl.RGBA,gl.UNSIGNED_BYTE,data);
      framebuffer.push([...data]);
    }
    const renderer = gl.getExtension('WEBGL_debug_renderer_info');
    const state = view.workbench.getState();
    const root = document.getElementById('workbench');
    const fit = Array.from(root.querySelectorAll('button')).find(button => button.textContent === 'Fit');
    const place = root.querySelector('select[aria-label="Place"]');
    const quality = Array.from(root.querySelectorAll('button')).find(button => button.textContent.includes('Overview terrain'));
    trace.frame = {surfaceId:first.id,frameId:first.frameId,submittedMs:first.time,coverage:first.coverage,
      surface:view.committedSurface,scene:{...view.sceneInfo},viewport:{width:innerWidth,height:innerHeight,dpr:devicePixelRatio},
      drawingBuffer:{width,height,dpr:devicePixelRatio},visibility:document.visibilityState,hasFocus:document.hasFocus(),
      contours:state.overlays.contours,qualityLabel:state.evidenceState?.quality?.label,
      qualityVisible:!!quality && quality.getBoundingClientRect().height > 0,canvasVisible:canvas.getBoundingClientRect().height > 0 &&
        getComputedStyle(canvas).visibility === 'visible',controls:{canvasFocus:canvas.tabIndex >= 0,
        fitEnabled:!!fit && !fit.disabled && fit.getBoundingClientRect().height > 0,
        contextEnabled:!!place && !place.disabled && place.getBoundingClientRect().height > 0},framebuffer,
      glError:gl.getError(),renderer:renderer ? gl.getParameter(renderer.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER),
      rendererSource:renderer ? 'unmasked-webgl' : 'masked-webgl'};
    canvas.addEventListener('keydown',event => {
      if (event.key !== 'ArrowLeft') return;
      trace.input = {key:event.key,trusted:event.isTrusted,atMs:performance.now(),surfaceId:view.frameSurface.id,
        before:view.camera.position.toArray()};
      setTimeout(() => {trace.input.after=view.camera.position.toArray();},0);
    },{capture:true,once:true});
    requestAnimationFrame(() => {
      trace.endMs = performance.now();
      const paint = performance.getEntriesByName('first-contentful-paint')[0]?.startTime;
      if (paint !== undefined && trace.feedbackMs !== null) trace.feedbackMs = Math.max(trace.feedbackMs,paint);
      else trace.feedbackMs = null;
    });
  },{once:true});
}

async function idleCadence(page) {
  return page.evaluate(() => new Promise(resolve => {
    let foreground = true;
    const ticks = [];
    function collect(now) {
      ticks.push(now);
      foreground &&= document.visibilityState === 'visible' && document.hasFocus();
      if (ticks.length < 121) {requestAnimationFrame(collect);return;}
      const intervalsMs = ticks.slice(1).map((stamp,index) => stamp-ticks[index]);
      const sort = [...intervalsMs].sort((a,b)=>a-b);
      resolve({foreground,intervalsMs,refreshHz:1000/sort[Math.floor(sort.length/2)]});
    }
    requestAnimationFrame(collect);
  }));
}

function captureRequests(cdp,base) {
  const rows = new Map();
  const errors = [];
  let document;
  const localPath = address => {
    const url = new URL(address);
    return url.origin === base.origin && url.pathname.startsWith(base.pathname) ?
      url.pathname.slice(base.pathname.length) || 'index.html' : null;
  };
  cdp.on('Network.requestWillBeSent',event => {
    const url = new URL(event.request.url);
    if (url.protocol === 'blob:' && url.origin === base.origin || url.protocol === 'data:') return;
    const path = localPath(url);
    if (event.redirectResponse || rows.has(event.requestId)) errors.push('Redirected or duplicate startup request');
    if (!path) {errors.push('Request outside frozen project base');return;}
    if (event.type === 'Document') document = event;
    rows.set(event.requestId,{id:event.requestId,path,start:event.timestamp,
      response:null,chunks:[],finish:null});
  });
  cdp.on('Network.requestServedFromCache',event => {if (rows.has(event.requestId)) errors.push('Unexpected cache hit');});
  cdp.on('Network.responseReceived',event => {
    const row = rows.get(event.requestId);
    if (!row) return;
    const response = event.response;
    const encoding = Object.entries(response.headers).find(([key]) => key.toLowerCase() === 'content-encoding')?.[1];
    row.response = {at:event.timestamp,status:response.status,headerBytes:response.encodedDataLength,
      cached:!!(response.fromDiskCache || response.fromServiceWorker || response.fromPrefetchCache),
      encoding:encoding?.toLowerCase() ?? 'identity'};
  });
  cdp.on('Network.dataReceived',event => {
    rows.get(event.requestId)?.chunks.push({at:event.timestamp,encodedBytes:event.encodedDataLength,bodyBytes:event.dataLength});
  });
  cdp.on('Network.loadingFinished',event => {
    const row = rows.get(event.requestId);
    if (row) row.finish = {at:event.timestamp,bytes:event.encodedDataLength};
  });
  cdp.on('Network.loadingFailed',event => {
    const row = rows.get(event.requestId);
    if (row) row.failed = event.timestamp;
  });
  return {rows,errors,document:()=>document};
}

async function capture(browser,base,aoi,environment,fixture) {
  const {width,height,dpr} = REFERENCE_LAYOUT.viewport;
  const context = await browser.newContext({viewport:{width,height},deviceScaleFactor:dpr,serviceWorkers:'block'});
  try {
    const page = await context.newPage();
    const cdp = await context.newCDPSession(page);
    const pageErrors = [];
    page.on('pageerror',error => pageErrors.push(error.message));
    await page.bringToFront();
    const idle = fixture ? null : await Promise.race([idleCadence(page),page.waitForTimeout(12000).then(() => null)]);
    if (!fixture && !idle) throw new Error('Reference foreground cadence unavailable');
    await cdp.send('Performance.enable');
    await cdp.send('Network.enable',{maxTotalBufferSize:16*1024*1024,maxResourceBufferSize:4*1024*1024});
    await cdp.send('Network.clearBrowserCache');
    await cdp.send('Network.setCacheDisabled',{cacheDisabled:true});
    await cdp.send('Network.setBypassServiceWorker',{bypass:true});
    await cdp.send('Network.emulateNetworkConditions',STARTUP_NETWORK);
    const capture = captureRequests(cdp,base);
    await page.addInitScript(installProbe);
    const address = new URL(base);
    address.search = new URLSearchParams({aoi,profile:STARTUP_PROFILE}).toString();
    const capturedUtc = new Date().toISOString();
    await page.goto(address.href,{waitUntil:'commit',timeout:15000});
    await page.waitForFunction(() => window.terrainStartupObservation?.endMs !== undefined,null,{timeout:15000});

    // Exercise the same keyboard action offered on the initial canvas.
    await page.locator('#view').focus();
    await page.keyboard.press('ArrowLeft');
    await page.waitForFunction(() => window.terrainStartupObservation?.input?.after,null,{timeout:3000});
    const {metrics} = await cdp.send('Performance.getMetrics');
    const navStart = metrics.find(metric => metric.name === 'NavigationStart')?.value;
    const document = capture.document();
    const observation = await page.evaluate(() => ({...window.terrainStartupObservation,performanceOrigin:performance.timeOrigin}));
    if (!Number.isFinite(navStart) || !document) throw new Error('Cold navigation monotonic timing unavailable');
    const relativeMs = at => (at-navStart)*1000;
    const requests = [];
    for (const raw of capture.rows.values()) {
      const startMs = relativeMs(raw.start);
      if (startMs > observation.endMs) continue;
      // Fetch completed early response bodies before deferred textures can evict them.
      for (let attempt = 0; !raw.finish && !raw.failed && attempt < 100; attempt++) {
        await new Promise(resolve => setTimeout(resolve,25));
      }
      const response = raw.response ? {...raw.response,atMs:relativeMs(raw.response.at)} : null;
      if (response) delete response.at;
      const finish = raw.finish ? {atMs:relativeMs(raw.finish.at),bytes:raw.finish.bytes} : null;
      if (raw.failed) pageErrors.push('Startup request failed: '+raw.path);
      let receivedHash = null;
      if (finish) {
        const body = await cdp.send('Network.getResponseBody',{requestId:raw.id});
        receivedHash = sha256(Buffer.from(body.body,body.base64Encoded ? 'base64' : 'utf8'));
      }
      requests.push({id:raw.id,path:raw.path,startMs,response,finish,sha256:receivedHash,
        chunks:raw.chunks.map(chunk => ({atMs:relativeMs(chunk.at),encodedBytes:chunk.encodedBytes,bodyBytes:chunk.bodyBytes}))});
    }
    await page.waitForFunction(() => window.tilepipe?.frameSurface?.coverage === 'settled',null,{timeout:45000});
    const terminal = await page.evaluate(() => ({settled:window.tilepipe.committedSurface,
      settledPose:window.tilepipe.camera.position.toArray()}));
    const cost = request => prePresentationBytes(request,observation.endMs);
    return {aoi,profile:STARTUP_PROFILE,capturedUtc,networkConditions:STARTUP_NETWORK,cacheDisabled:true,
      serviceWorkersBlocked:true,navStart,documentStart:document.timestamp,documentWall:document.wallTime,
      ...observation,...terminal,environment:{...environment,idle},requests,encodedTotal:requests.reduce((sum,row) => sum+cost(row),0),
      partialBytes:requests.filter(row => !row.finish || row.finish.atMs > observation.endMs).reduce((sum,row) => sum+cost(row),0),
      errors:[...pageErrors,...capture.errors]};
  } finally {await context.close();}
}

const {values} = parseArgs({options:{runtime:{type:'string'},'base-url':{type:'string'},'source-sha':{type:'string'},
  'content-manifest-sha256':{type:'string'},reference:{type:'string'},out:{type:'string'},fixture:{type:'boolean'}}});
if (!values.runtime || !values['base-url'] || !values.out || !digest(values['content-manifest-sha256']) ||
    !/^[a-f0-9]{40}$/.test(values['source-sha'] ?? '') || (!values.fixture && !values.reference)) {
  throw new Error('Use --runtime, --base-url, --out, --source-sha, --content-manifest-sha256 and --reference or --fixture');
}
const base = projectBase(values['base-url']);
const identity = await inspectCandidate(values.runtime,base,{expectedManifestSha:values['content-manifest-sha256'],
  expectedSourceCommit:values['source-sha'],requiredRuntime:['index.html','app.js','styles.css','workbench.css']});
const out = resolve(values.out);
function requireOutside(path) {
  const rel = relative(identity.root,path);
  if (!rel || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..'+sep))) throw new Error('Write startup evidence outside runtime');
}
requireOutside(out);
await mkdir(dirname(out),{recursive:true});
requireOutside(await realpath(dirname(out)));
const manifest = JSON.parse((await identity.read('content-manifest.json')).toString('utf-8'));
const runtimeFiles = Object.fromEntries(manifest.files.filter(row => row.scope === 'runtime').map(row=>[row.path,row.sha256]));
const reference = values.reference ? JSON.parse(await readFile(values.reference,'utf-8')) : null;
if (!values.fixture && (!reference || reference.browser !== 'Chromium' || !reference.device?.trim() ||
    !reference.renderer?.trim() || !reference.browserVersion?.trim())) throw new Error('Invalid independently pinned reference');
const descriptors = new Map();
for (const aoi of STARTUP_AOIS) {
  const descriptor = JSON.parse((await identity.runtime('data/'+aoi+'/startup.json')).toString('utf-8'));
  descriptors.set(aoi,descriptor);
  await Promise.all(requiredStartupFiles(aoi,descriptor).map(identity.runtime));
}

const browser = await chromium.launch({headless:!!values.fixture,
  args:values.fixture ? ['--use-gl=angle','--use-angle=swiftshader','--enable-unsafe-swiftshader'] : []});
const cases = [];
try {
  const environment = {device:reference?.device ?? 'Software fixture',browser:'Chromium',browserVersion:browser.version(),
    renderer:null,hardware:await deviceEvidence(browser),displays:values.fixture ? [] : await displayEvidence()};
  for (const aoi of STARTUP_AOIS) {
    const descriptor = descriptors.get(aoi);
    const row = await capture(browser,base,aoi,environment,values.fixture);
    row.environment.renderer = row.frame.renderer;
    const result = checkStartupCase(row,{aoi,descriptor,runtimeFiles,reference,fixture:values.fixture});
    cases.push({aoi,result,row});
    console.log(aoi,JSON.stringify(result));
  }
} finally {await browser.close();}
const contract = await startupContract();
await writeFile(out,JSON.stringify({schema:1,kind:values.fixture ? 'startup-measurement-fixture' : STARTUP_KIND,
  content_id:identity.contentId,source_sha:identity.sourceCommit,content_manifest_sha256:identity.manifestSha,
  checker_hash:contract.checkerHash,workload_hash:contract.workloadHash,cases},null,2)+'\n',{flag:'wx'});
process.exitCode = cases.every(record => record.result.status === 'pass') ? 0 : 1;
