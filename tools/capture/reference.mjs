// Explicit local measurement entry point. No uploads and no automatic reference certification.
import {parseArgs} from 'node:util';
import {mkdir,writeFile,readFile} from 'node:fs/promises';
import {resolve,dirname} from 'node:path';
import {hostname,platform,release,cpus} from 'node:os';
import {createHash} from 'node:crypto';
import {build} from 'esbuild';
import {chromium} from 'playwright';
import {AOIS,PROFILES,WORKLOADS} from './performance/workloads.mjs';
import {evaluateTimingTrace,evaluateSustainedTrace} from './performance/timing.mjs';
import {REFERENCE_LAYOUT,deviceEvidence,displayEvidence,qualifyReference} from './performance/reference_environment.mjs';
import {bindCaptureBrowser,validateBinding,verifyServedRuntime} from './performance/content_binding.mjs';
import {referenceWatchdogMs} from './performance/session.mjs';

const {values:o} = parseArgs({options:{base:{type:'string'},aoi:{type:'string'},profile:{type:'string'},
  workload:{type:'string'},out:{type:'string'},device:{type:'string'},suite:{type:'string',default:'functional'},
  sustain:{type:'string',default:'0'},'content-manifest':{type:'string'},'content-manifest-sha256':{type:'string'},
  'checker-hash':{type:'string'},help:{type:'boolean'}}});
if(o.help){console.log('node tools/capture/capture.mjs --base URL --aoi ID --profile ID --workload B0..B4 --out DIR --suite functional|reference --device LABEL [--sustain 300] [--content-manifest FILE --content-manifest-sha256 SHA256 --checker-hash SHA256]');process.exit(0);}
const workload=WORKLOADS.find(w=>w.id===o.workload),seconds=Number(o.sustain);
if(!workload||!AOIS.includes(o.aoi)||!PROFILES.includes(o.profile)||!o.out||!o.device?.trim()||
  !['functional','reference'].includes(o.suite)||![0,300].includes(seconds))throw new Error('Invalid required capture arguments; use --help');
const address=new URL(o.base);
if(!['http:','https:'].includes(address.protocol)||address.username||address.password||address.search||address.hash)
  throw new Error('Capture base must be an HTTP(S) project directory');
const base=new URL(address);
const manifestBytes=o['content-manifest']?await readFile(o['content-manifest']):null;
const manifest=manifestBytes?JSON.parse(manifestBytes):null;
const witnessHash=o['content-manifest-sha256'];
if(o.suite==='reference'&&(!manifest||!witnessHash))
  throw new Error('Reference capture requires the independently authenticated content manifest and exact --content-manifest-sha256');
if(witnessHash&&(!manifestBytes||createHash('sha256').update(manifestBytes).digest('hex')!==witnessHash))
  throw new Error('Independent detached content manifest differs from its trusted SHA-256');
const binding=manifest?validateBinding(manifest,manifest.content_id,o['checker-hash'],witnessHash):null;
address.searchParams.set('aoi',o.aoi);address.searchParams.set('profile',o.profile);
const output=resolve(o.out);
await mkdir(dirname(output),{recursive:true});
await mkdir(output,{recursive:false}); // Never overwrite a prior observation.
const software=o.suite==='functional';
const errors=[];
let browser,environment,browserBinding;

async function fetchBytes(url,limit) {
  const response=await fetch(url,{cache:'no-store',redirect:'error',signal:AbortSignal.timeout(60000)});
  if(!response.ok)throw new Error(`Frozen runtime fetch failed: ${response.status}`);
  const chunks=[];let bytes=0;
  for await(const chunk of response.body){
    bytes+=chunk.length;
    if(bytes>limit)throw new Error('Frozen runtime response exceeds capture bound');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function measureIdleCadence(page) {
  return page.evaluate(() => new Promise((resolve,reject) => {
    const ticks=[];
    let raf,foreground=true;
    const timeout=setTimeout(()=>{
      cancelAnimationFrame(raf);
      reject(new Error('Independent idle cadence probe timed out'));
    },12000);
    function sample(timestamp) {
      foreground &&= document.visibilityState === 'visible' && document.hasFocus();
      ticks.push(timestamp);
      if (ticks.length < 121) {raf=requestAnimationFrame(sample);return;}
      clearTimeout(timeout);
      const intervalsMs=ticks.slice(1).map((t,i)=>t-ticks[i]);
      const sorted=[...intervalsMs].sort((a,b)=>a-b);
      resolve({refreshHz:1000/sorted[Math.floor(sorted.length/2)],intervalsMs,foreground});
    }
    raf=requestAnimationFrame(sample);
  }));
}

try{
  const bindingBefore=binding?await verifyServedRuntime(base,binding,fetchBytes):null;
  const bundle=await build({stdin:{resolveDir:process.cwd(),contents:
    "export {captureSession} from './tools/capture/performance/session.mjs';\n"+
    "export {observeJsHeap} from './viewer/src/streaming_telemetry.js';\n"+
    "export {createResourceInventory} from './viewer/src/resource_inventory.js';"},bundle:true,format:'iife',
    globalName:'TerrainCapture',write:false});
  browser=await chromium.launch({headless:software,args:software?
    ['--use-gl=angle','--use-angle=swiftshader','--enable-unsafe-swiftshader']:[]});
  const {width,height,dpr}=REFERENCE_LAYOUT.viewport;
  const page=await browser.newPage({viewport:{width,height},deviceScaleFactor:dpr,serviceWorkers:'block'});
  browserBinding=binding?.contentManifestSha256?bindCaptureBrowser(page,base,binding):null;
  page.on('pageerror',e=>errors.push(e.message));
  page.on('console', message=>{
    if(message.type()==='error')errors.push(message.text());
  });
  await page.bringToFront();
  const idle=await measureIdleCadence(page);
  await page.goto(address.href);
  await page.bringToFront();
  await page.waitForFunction(({aoi,profile})=>{
    const v=window.tilepipe;
    return v?.coverage==='settled'&&v.tile.tile_id===aoi&&v.profile===profile;
  },{aoi:o.aoi,profile:o.profile},{timeout:60000});
  if(workload.overlays.includes('state'))await page.getByText('Synthetic replay',{exact:true}).waitFor();
  await page.evaluate(w=>{
    const v=window.tilepipe,dispatch=v.workbench.dispatch;
    dispatch({type:'base-map/change',value:w.baseMap});
    dispatch({type:'display/preview',value:w.display==='opaque'?'flat-opaque':'optical-additive'});
    for(const overlay of ['contours','grid','entities','scatter','streams','state'])
      dispatch({type:'overlay/change',overlay,value:w.overlays.includes(overlay)});
    if(!v.setBenchmarkHero(w.heroCount?'ent_generator_portable_a':null))throw new Error('Required hero unavailable');
    v.resetCamera();
  },workload);
  const observed=await page.evaluate(async()=>{
    const v=window.tilepipe,gl=v.renderer.getContext(),debug=gl.getExtension('WEBGL_debug_renderer_info');
    await new Promise(requestAnimationFrame);
    const battery=await navigator.getBattery?.().catch(()=>null);
    return {renderer:debug?gl.getParameter(debug.UNMASKED_RENDERER_WEBGL):gl.getParameter(gl.RENDERER),
      rendererSource:debug?'unmasked-webgl':'masked-webgl',
      userAgent:navigator.userAgent,width:innerWidth,height:innerHeight,dpr:devicePixelRatio,
      visibility:document.visibilityState,hasFocus:document.hasFocus(),surface:v.committedSurface,
      coverage:v.coverage,drawingBuffer:{width:gl.drawingBufferWidth,height:gl.drawingBufferHeight,dpr:v.renderer.getPixelRatio()},
      powerState:battery?{charging:battery.charging}:null,
      camera:{position:v.camera.position.toArray(),quaternion:v.camera.quaternion.toArray(),
        target:v.controls.target.toArray()},state:v.workbench.getState()};
  });
  const device=await deviceEvidence(browser);
  const displays=software?[]:await displayEvidence();
  const qualification=qualifyReference({device,displays,idle,observed});
  environment={...observed,refreshHz:!software&&qualification.cadence?60:null,
    device:o.device,browser:'Chromium',browserVersion:browser.version(),
    host:{name:hostname(),os:platform(),version:release(),cpu:cpus()[0]?.model},scope:o.suite,
    referenceLayout:REFERENCE_LAYOUT,idleCadence:idle,hardwareEvidence:device,displayModes:displays,qualification};
  if(!software&&Object.values(qualification).some(value=>!value))
    throw new Error(`Reference environment unavailable: ${Object.keys(qualification).filter(k=>!qualification[k]).join(', ')}`);

  const expected={context:{aoi:o.aoi,profile:o.profile,generation:observed.surface.generation,coverage:'settled'},
    activeSurfaceId:observed.surface.active_surface_id,
    drawingBuffer:software?observed.drawingBuffer:REFERENCE_LAYOUT.drawingBuffer};
  await page.evaluate(bundle.outputFiles[0].text);
  await browserBinding?.beginTiming(o.aoi);
  const outcome=await page.evaluate(async({environment,expected,durationMs,timeoutMs})=>{
    const inventory=TerrainCapture.createResourceInventory();
    if(window.tilepipe.resourceCapture)throw new Error('Resource collector already occupied');
    window.tilepipe.resourceCapture=inventory;
    const before=TerrainCapture.observeJsHeap();
    let result;
    try {
      result={capture:await TerrainCapture.captureSession(window.tilepipe,{environment,expected,durationMs,timeoutMs})};
    } catch (error) {
      result={capture:error.capture,error:{code:error.code ?? 'capture_failed',message:error.message,
        cleanupErrors:error.cleanupErrors ?? []}};
    } finally {
      window.tilepipe.resourceCapture=null;
      inventory.dispose();
    }
    return {...result,jsHeap:{before,after:TerrainCapture.observeJsHeap()}};
  },{environment,expected,durationMs:seconds*1000,timeoutMs:referenceWatchdogMs(seconds*1000)});
  const boundBrowser=browserBinding?.endTiming()??null;
  if(boundBrowser?.duringTimingRequests){
    outcome.error={code:'runtime_io_during_timing',message:'Reference timing overlaps new network requests'};
  }
  const captured=outcome.capture;
  const bindingAfter=binding?await verifyServedRuntime(base,binding,fetchBytes):null;
  const result={version:1,kind:'raw-renderer-capture',capturedAt:new Date().toISOString(),
    contentId:binding?.contentId??null,checkerHash:binding?.checkerHash??null,
    contentBinding:{before:bindingBefore,after:bindingAfter,browser:boundBrowser},
    aoi:o.aoi,profile:o.profile,workload,workloadHash:createHash('sha256').update(JSON.stringify(workload)).digest('hex'),
    scope:o.suite,activeSurfaceId:observed.surface.active_surface_id,errors,...captured,jsHeap:outcome.jsHeap,
    captureFailure:outcome.error,
    timing:outcome.error?{status:'unavailable',unavailable:[outcome.error.code]}:
      seconds?evaluateSustainedTrace(captured.trace):evaluateTimingTrace(captured.trace),
    releaseAcceptance:'unverified: independent candidate gates must accept raw workload, resources and reference environment'};
  await writeFile(resolve(output,'capture.json'),JSON.stringify(result)+'\n');
  if(outcome.error)throw new Error(outcome.error.message);
  await page.screenshot({path:resolve(output,'capture.png')});
  console.log(JSON.stringify({output,frames:captured.trace.frames.length,timing:result.timing.status,scope:o.suite}));
  if(errors.length||(!software&&result.timing.status!=='pass'))process.exitCode=1;
}catch(error){
  await writeFile(resolve(output,'failure.json'),JSON.stringify({status:'failed',reason:error.message,environment,errors})+'\n');
  throw error;
}finally{browserBinding?.dispose();await browser?.close();}
