// Capture interactive stress and renderer diagnostics separately from reference timings.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdir, readFile, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {parseArgs} from 'node:util';
import {build} from 'esbuild';
import {chromium} from 'playwright';
import {AOIS, PROFILES} from './performance/workloads.mjs';
import {validateBinding, verifyServedRuntime} from './performance/content_binding.mjs';

const {values} = parseArgs({options:{
  base:{type:'string'},out:{type:'string'},aoi:{type:'string',default:AOIS[0]},profile:{type:'string',default:'workstation'},
  'alternate-profile':{type:'string'},
  'content-manifest':{type:'string'},'content-manifest-sha256':{type:'string'},'checker-hash':{type:'string'},
}});
const base = new URL(values.base);
if (!['http:','https:'].includes(base.protocol) || !base.pathname.endsWith('/') || base.search || base.hash ||
    base.username || base.password || !values.out || !AOIS.includes(values.aoi) || !PROFILES.includes(values.profile))
  throw new Error('Pass a project directory URL, valid AOI/profile and a fresh output directory');
const manifestFlags = [values['content-manifest'],values['content-manifest-sha256'],values['checker-hash']];
assert(!manifestFlags.some(Boolean) || manifestFlags.every(Boolean),'Provide all frozen binding inputs together');
let binding;
if (manifestFlags[0]) {
  const bytes=await readFile(manifestFlags[0]);
  assert.equal(createHash('sha256').update(bytes).digest('hex'),manifestFlags[1]);
  const manifest=JSON.parse(bytes);
  binding=validateBinding(manifest,manifest.content_id,manifestFlags[2],manifestFlags[1]);
}
await mkdir(values.out);
const local = {aoi:values.aoi,profile:values.profile};
const alternate = {aoi:AOIS.find(aoi=>aoi!==local.aoi),profile:values['alternate-profile']??PROFILES.find(profile=>profile!==local.profile)};
assert(PROFILES.includes(alternate.profile)&&alternate.profile!==local.profile,'The alternate capture uses a separate declared profile');
const chunks = /\/terrain_(c[0-3]_[0-3])_lod[0-4]\.glb$/;
const bundle = await build({stdin:{resolveDir:process.cwd(),contents:
  "export {createResourceInventory} from './viewer/src/resource_inventory.js';\n"+
  "export {observeJsHeap} from './viewer/src/streaming_telemetry.js';"},bundle:true,format:'iife',
  globalName:'TerrainDiagnostics',write:false});

async function fetchBytes(url,limit) {
  const response=await fetch(url,{redirect:'error',cache:'no-store',signal:AbortSignal.timeout(60_000)});
  if (!response.ok) throw new Error('Frozen diagnostic response unavailable');
  const buffers=[];
  let size=0;
  for await(const chunk of response.body) {
    size+=chunk.length;
    if(size>limit) throw new Error('Frozen diagnostic response exceeds its bound');
    buffers.push(chunk);
  }
  return Buffer.concat(buffers,size);
}

async function waitUntil(condition,description) {
  const deadline=performance.now()+15_000;
  while(!condition()) {
    if(performance.now()>deadline) throw new Error(description);
    await new Promise(resolve=>setTimeout(resolve,20));
  }
}

async function holdChunks(page,aoi) {
  const pending=[];
  const requests=[];
  let held=true;
  await page.route(chunks,async route=>{
    const pathname=new URL(route.request().url()).pathname;
    if(!held||!pathname.startsWith(new URL(`data/${aoi}/`,base).pathname)) return route.continue();
    requests.push({path:pathname,chunkId:pathname.match(chunks)[1],timeMs:performance.now()});
    await new Promise(resolve=>pending.push(resolve));
    try { await route.continue(); } catch { /* A superseded browser request can already be aborted. */ }
  });
  return {requests,releaseOne(){pending.shift()?.();},release(){
    held=false;
    pending.splice(0).forEach(release=>release());
  }};
}

async function load(page,selection) {
  const url=new URL(base);
  url.searchParams.set('aoi',selection.aoi);
  url.searchParams.set('profile',selection.profile);
  await page.goto(url.href);
  await page.waitForFunction(()=>Boolean(window.tilepipe?.workbench));
}

function awaitSurface(page,selection,coverage) {
  return page.waitForFunction(({aoi,profile,coverage})=>{
    const surface=window.tilepipe?.committedSurface;
    const frame=window.tilepipe?.frameSurface;
    return surface?.aoi===aoi&&surface.profile===profile&&surface.coverage===coverage&&frame?.id===surface.active_surface_id;
  },{...selection,coverage});
}

async function startRecorder(page) {
  await page.evaluate(bundle.outputFiles[0].text);
  await page.evaluate(()=>{
    const {createResourceInventory,observeJsHeap}=TerrainDiagnostics;
    const viewer=window.tilepipe;
    if(viewer.resourceCapture) throw new Error('Renderer collector occupied');
    const inventory=createResourceInventory();
    const frames=[];
    let overflow=false;
    viewer.resourceCapture=inventory;
    const before=observeJsHeap();
    const detach=viewer.observeFrames(frame=>{
      if(frames.length>=2400) {overflow=true;return;}
      frames.push({...frame,surface:viewer.committedSurface,lodTint:viewer.terrainUniforms.u_debugLod.value});
    });
    window.finishTerrainDiagnostic=()=>{
      detach();
      viewer.resourceCapture=null;
      inventory.dispose();
      return {frames,overflow,jsHeap:{before,after:observeJsHeap()}};
    };
  });
}

async function finishRecorder(page) {
  const result=await page.evaluate(()=>window.finishTerrainDiagnostic());
  assert(result.frames.length>0 && !result.overflow,'Renderer capture is empty or incomplete');
  return result;
}

async function priorityProbe(browser,selection,baseline) {
  const page=await browser.newPage({viewport:{width:1366,height:768}});
  const gate=await holdChunks(page,selection.aoi);
  try {
    await load(page,selection);
    await awaitSurface(page,selection,'refining');
    await waitUntil(()=>gate.requests.length===4,'Four active canonical requests did not reach the gate');
    let movement;
    if (baseline) {
      await startRecorder(page);
      const excluded=[...gate.requests.map(row=>row.chunkId),baseline[4].chunkId];
      movement=await page.evaluate(({excluded})=>{
        const {tile,camera,controls,exaggeration}=window.tilepipe;
        const chunk=tile.chunks.find(row=>!excluded.includes(row.id) && /^c[03]_[03]$/.test(row.id)) ??
          tile.chunks.find(row=>!excluded.includes(row.id));
        const before=controls.target.toArray();
        const middle=chunk.aabb.min.map((value,index)=>(value+chunk.aabb.max[index])/2);
        const extent=tile.extent_m/2,scale=tile.table.scale;
        controls.target.set((middle[0]-extent)/scale,(middle[1]-tile.height.min)*exaggeration/scale+.01,
          (middle[2]-extent)/scale);
        camera.position.copy(controls.target);
        camera.position.y+=.62;
        camera.position.z-=.24;
        controls.update();
        return {chunkId:chunk.id,before,after:controls.target.toArray()};
      },{excluded});
      await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
    }
    gate.releaseOne();
    await waitUntil(()=>gate.requests.length===5,'The next selected chunk did not start');
    const requests=[...gate.requests];
    gate.release();
    await awaitSurface(page,selection,'settled');
    const settled = baseline?await page.evaluate(()=>({surface:window.tilepipe.committedSurface,
      target:window.tilepipe.controls.target.toArray()})):undefined;
    return {requests,movement,settled,...(baseline?await finishRecorder(page):{})};
  } finally {
    gate.release();
    await page.close();
  }
}

async function rapidSwitch(browser) {
  const page=await browser.newPage({viewport:{width:1366,height:768}});
  const gate=await holdChunks(page,alternate.aoi);
  const returned={aoi:local.aoi,profile:alternate.profile};
  try {
    await load(page,local);
    await awaitSurface(page,local,'settled');
    await startRecorder(page);
    await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
    const switchTo=selection=>page.evaluate(({aoi,profile})=>window.tilepipe.workbench.dispatch(
      {type:'content/request',aoi,contentProfile:profile}),selection);
    await switchTo(alternate);
    await awaitSurface(page,alternate,'refining');
    await waitUntil(()=>gate.requests.length>=1,'Alternate AOI had no live request to supersede');
    const superseded=await page.evaluate(()=>window.tilepipe.committedSurface);
    await switchTo(returned);
    await page.waitForFunction(({aoi,profile})=>{
      const request=window.tilepipe?.workbench.getState();
      return request?.aoi===aoi&&request.contentProfile===profile;
    },returned);
    gate.release();
    await awaitSurface(page,returned,'settled');
    const terminal=await page.evaluate(()=>window.tilepipe.committedSurface);
    return {local,alternate,returned,superseded,terminal,heldRequests:gate.requests,...await finishRecorder(page)};
  } finally {
    gate.release();
    await page.close();
  }
}

async function debugViews(browser) {
  const page=await browser.newPage({viewport:{width:1366,height:768}});
  try {
    await load(page,local);
    await awaitSurface(page,local,'settled');
    await startRecorder(page);
    for (const mode of ['wireframe','lod']) await page.evaluate(async mode=>{
      window.tilepipe.setDebug(mode);
      for(let i=0;i<16;i++) await new Promise(requestAnimationFrame);
    },mode);
    return {local,...await finishRecorder(page)};
  } finally {
    await page.close();
  }
}

let browser;
const result={schema:1,kind:'interactive-streaming-diagnostics',scope:'software-browser-observation',
  capturedAt:new Date().toISOString(),
  contentId:binding?.contentId??null,checkerHash:binding?.checkerHash??null};
try {
  result.before=binding?await verifyServedRuntime(base,binding,fetchBytes):null;
  browser=await chromium.launch({headless:true,args:['--use-gl=angle','--use-angle=swiftshader','--enable-unsafe-swiftshader']});
  result.browser=browser.version();
  result.movement=[];
  for (const selection of [local,alternate]) {
    const control=await priorityProbe(browser,selection);
    const moved=await priorityProbe(browser,selection,control.requests);
    result.movement.push({...moved,control:control.requests,context:selection});
    assert.deepEqual(moved.requests.slice(0,4).map(row=>row.chunkId),control.requests.slice(0,4).map(row=>row.chunkId));
    assert.notEqual(moved.requests[4].chunkId,control.requests[4].chunkId,'Camera movement did not reprioritize the queued chunk');
    assert(moved.settled.target.every((value,index)=>Math.abs(value-moved.movement.after[index])<.0001),
      'Canonical commit reset the moved camera target');
  }
  result.rapidSwitch=await rapidSwitch(browser);
  result.debug=await debugViews(browser);
  result.after=binding?await verifyServedRuntime(base,binding,fetchBytes):null;
} catch(error) {
  result.failure=String(error?.message??error);
  throw error;
} finally {
  await browser?.close();
  await writeFile(join(values.out,'streaming-diagnostics.json'),JSON.stringify(result)+'\n',{flag:'wx'});
}
