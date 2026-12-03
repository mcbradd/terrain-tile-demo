// Opt-in W04.3 integration probe on the actual workbench renderer.
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {readFile,mkdir,writeFile,stat} from 'node:fs/promises';
import {extname,resolve,relative,sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';
import {build} from 'esbuild';
import {validateBinding,verifyServedRuntime} from '../tools/capture/performance/content_binding.mjs';
import {evaluateDisposal,textureResidency} from '../tools/capture/performance/resources.mjs';
import {launchBrowser} from './verification_browser.mjs';

const {values} = parseArgs({options:{
  site:{type:'string'},base:{type:'string'},out:{type:'string'},width:{type:'string'},height:{type:'string'},
  'checker-hash':{type:'string'},'content-manifest':{type:'string'},
}});
if (Boolean(values.site) === Boolean(values.base) || !values.out)
  throw new Error('Use exactly one of --site or --base, and provide --out.');
if (Boolean(values['checker-hash']) !== Boolean(values['content-manifest']))
  throw new Error('Pass both --content-manifest and --checker-hash for release evidence.');
const root = fileURLToPath(new URL('../',import.meta.url));
const mime = {'.html':'text/html','.js':'text/javascript','.css':'text/css','.json':'application/json',
  '.png':'image/png','.jpg':'image/jpeg','.glb':'model/gltf-binary','.wasm':'application/wasm','.woff2':'font/woff2'};
const prefix = '/terrain-tile-demo/';
const served = values.site && resolve(values.site);
const server = served && createServer(async (request,response) => {
  try {
    const path = new URL(request.url,'http://127.0.0.1').pathname;
    if (!path.startsWith(prefix)) { response.writeHead(404).end(); return; }
    let file = resolve(served,decodeURIComponent(path.slice(prefix.length)));
    const tail = relative(served,file);
    if (tail === '..' || tail.startsWith('..' + sep)) { response.writeHead(404).end(); return; }
    if ((await stat(file)).isDirectory()) file = resolve(file,'index.html');
    response.writeHead(200,{'Content-Type':mime[extname(file)] ?? 'application/octet-stream'});
    response.end(await readFile(file));
  } catch {response.writeHead(404).end();}
});
if (server) await new Promise(done => server.listen(0,'127.0.0.1',done));
const base = new URL(values.base ?? `http://127.0.0.1:${server.address().port}${prefix}`);
assert.equal(base.pathname,prefix);

async function fetchBytes(url, limit) {
  const response = await fetch(url,{cache:'no-store',redirect:'error',signal:AbortSignal.timeout(60_000)});
  if (!response.ok) throw new Error('Frozen resource probe could not fetch the approved inventory');
  const buffers = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > limit) throw new Error('Resource probe response exceeds its bound');
    buffers.push(chunk);
  }
  return Buffer.concat(buffers,size);
}

let browser;
try {
  const manifest = values['content-manifest'] ? JSON.parse(await readFile(values['content-manifest'],'utf8')) : null;
  const binding = manifest && validateBinding(manifest,manifest.content_id,values['checker-hash']);
  const before = binding ? await verifyServedRuntime(base,binding,fetchBytes) : null;
  const source = await build({bundle:true,write:false,stdin:{resolveDir:root,contents:[
    "import {createResourceInventory} from './viewer/src/resource_inventory.js';",
    "import {textureResidency} from './tools/capture/performance/resources.mjs';",
    "window.resourceProbe={createResourceInventory,textureResidency};",
  ].join('\n')}});
  browser = await launchBrowser('chromium',{software:true});
  if (!browser) throw new Error('The integrated resource check needs Chromium.');
  const width = Number(values.width ?? 1920), height = Number(values.height ?? 1080);
  const page = await browser.newPage({viewport:{width,height},deviceScaleFactor:1});
  const errors = [];
  page.on('pageerror',error => errors.push(error.message));
  const probeUrl = new URL('resource-inventory-test.js',base).href;
  await page.route(probeUrl,route => route.fulfill({contentType:'text/javascript',body:source.outputFiles[0].text}));
  base.searchParams.set('profile','workstation');
  await page.goto(base.href);
  await page.waitForFunction(() => window.tilepipe?.rendererResources && window.tilepipe?.workbench);
  await page.addScriptTag({url:probeUrl});
  await page.evaluate(() => {
    const viewer = window.tilepipe;
    const {createResourceInventory,textureResidency} = window.resourceProbe;
    viewer.resourceCapture = createResourceInventory();
    window.resourceFrames = new Map();
    window.resourcePeaks = new Map();
    window.resourceHistory = [];
    window.unsubscribeResource = viewer.observeFrames(frame => {
      if (!frame.resources) return;
      const context = frame.context;
      if (window.resourceHistory.length < 20_000) {
        window.resourceHistory.push({...frame,surface:viewer.committedSurface});
      }
      const key = [context.aoi,context.profile,context.generation,context.coverage].join('/');
      window.resourceFrames.set(key,frame);
      const peak = window.resourcePeaks.get(key);
      const memory = frame.resources.textures.reduce((total,item) => total + textureResidency(item),0);
      if (!peak || memory > peak.memory)
        window.resourcePeaks.set(key,{frame,memory});
    });
  });
  const context = () => page.evaluate(() => window.tilepipe.workbench.getState().renderedContext);
  async function inspect(target) {
    await page.waitForFunction(({aoi,profile}) => {
      const state = window.tilepipe.workbench.getState();
      const rendered = state.renderedContext;
      if (state.contextRequest.status !== 'ready' || rendered.coverage !== 'settled' ||
          rendered.aoi !== aoi || rendered.contentProfile !== profile) return false;
      return [...window.resourceFrames.values()].some(frame => frame.activeSurfaceId === rendered.activeSurfaceId);
    },target,{timeout:45000});
    const inspected = await page.evaluate(() => {
      const viewer = window.tilepipe;
      const rendered = viewer.workbench.getState().renderedContext;
      const frame = [...window.resourceFrames.values()].find(sample => sample.activeSurfaceId === rendered.activeSurfaceId);
      return {frame,chunks:viewer.rendererResources().committedSurface?.chunks?.length};
    });
    assert.equal(inspected.chunks,16,'Every canonical chunk is loaded in the displayed selection');
    assert.equal(inspected.frame.resources.status,'current',JSON.stringify({
      errors:inspected.frame.resources.errors,
      counts:inspected.frame.resources.counts,
      recognized:inspected.frame.resources.reconciledTextureHandles,
    }));
    return inspected.frame;
  }
  async function switchTo(target) {
    await page.evaluate(({aoi,profile}) => window.tilepipe.workbench.dispatch({
      type:'content/request',aoi,contentProfile:profile,
    }),target);
    return inspect(target);
  }
  const initial = await context();
  // Context can initially be absent just before the first overview attach.
  if (!initial?.aoi) await page.waitForFunction(() => window.tilepipe.workbench.getState().renderedContext?.aoi);
  const current = await context();
  const first = {aoi:current.aoi,profile:'workstation'};
  const second = {aoi:current.aoi === 'anza_borrego_01' ? 'st_helens_01' : 'anza_borrego_01',profile:'mobile_ar'};
  await inspect(first);
  await switchTo(second);
  const warmed = await switchTo(first);
  const bytes = frame => frame.resources.textures.reduce((total,item) => total + textureResidency(item),0);
  const cycles = [];
  for(let n=1;n<=20;n++) {
    const away = await switchTo(second);
    const returned = await switchTo(first);
    cycles.push({cycleId:'switch-return-' + n,disposed:returned.resources.status === 'current' &&
      returned.context.coverage === 'settled',...returned.resources.counts,
      awayFrameId:away.frameId,returnedFrameId:returned.frameId,
      awayCounts:away.resources.counts,awayBytes:bytes(away),returnedBytes:bytes(returned),
      awaySurface:away.activeSurfaceId,returnedSurface:returned.activeSurfaceId});
  }
  const frames = await page.evaluate(() => {
    const retained = [...window.resourcePeaks.values()].map(({frame,memory}) => ({
      id:frame.frameId,context:frame.context,errors:frame.resources.errors,drawingBuffer:frame.drawingBuffer,
      bytes:memory,counts:frame.resources.counts,passes:frame.resources.passes,
      contentBytes:frame.resources.textures.filter(row => row.scope !== 'overhead')
        .reduce((sum,row) => sum + window.resourceProbe.textureResidency(row),0),
    }));
    window.unsubscribeResource();
    window.tilepipe.resourceCapture.dispose();
    window.tilepipe.resourceCapture = null;
    return retained;
  });
  const verified = evaluateDisposal(warmed.resources.counts,cycles);
  const transcript = await page.evaluate(({first,last}) => window.resourceHistory
    .filter(frame => frame.frameId >= first && frame.frameId <= last),
    {first:warmed.frameId,last:cycles.at(-1).returnedFrameId});
  const after = binding ? await verifyServedRuntime(base,binding,fetchBytes) : null;
  const report = {
    kind:'integrated-headless-functional-resource-capture',softwareWebGL:true,browser:browser.version(),
    capturedAt:new Date().toISOString(),
    schema:2,contentId:binding?.contentId ?? null,checkerHash:binding?.checkerHash ?? null,
    contentBinding:{before,after},baselineFrameId:warmed.frameId,transcript,
    viewport:{width,height,dpr:1},baseline:warmed.resources,first,second,
    cycles,disposal:verified,frames,
    browserErrors:errors,
  };
  const output = resolve(values.out);
  await mkdir(output,{recursive:true});
  await writeFile(resolve(output,'resource-disposal.json'),JSON.stringify(report,null,2) + '\n');
  assert.deepEqual(errors,[]);
  assert.equal(verified.status,'pass',JSON.stringify(verified.errors));
  console.log('PASS actual 20 AOI/profile switch-and-return disposal cycles');
} finally {
  await browser?.close();
  if (server) await new Promise(done => server.close(done));
}
