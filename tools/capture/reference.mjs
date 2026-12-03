// Explicit local measurement entry point. No uploads and no automatic reference certification.
import {parseArgs} from 'node:util';
import {mkdir,writeFile} from 'node:fs/promises';
import {resolve,dirname} from 'node:path';
import {hostname,platform,release,cpus} from 'node:os';
import {createHash} from 'node:crypto';
import {build} from 'esbuild';
import {chromium} from 'playwright';
import {AOIS,PROFILES,WORKLOADS} from './performance/workloads.mjs';
import {evaluateTimingTrace,evaluateSustainedTrace} from './performance/timing.mjs';

const {values:o} = parseArgs({options:{base:{type:'string'},aoi:{type:'string'},profile:{type:'string'},
  workload:{type:'string'},out:{type:'string'},device:{type:'string'},suite:{type:'string',default:'functional'},
  sustain:{type:'string',default:'0'},help:{type:'boolean'}}});
if(o.help){console.log('node tools/capture/capture.mjs --base URL --aoi ID --profile ID --workload B0..B4 --out DIR --suite functional|reference --device LABEL [--sustain 300]');process.exit(0);}
const workload=WORKLOADS.find(w=>w.id===o.workload),seconds=Number(o.sustain);
if(!workload||!AOIS.includes(o.aoi)||!PROFILES.includes(o.profile)||!o.out||!o.device?.trim()||
  !['functional','reference'].includes(o.suite)||![0,300].includes(seconds))throw new Error('Invalid required capture arguments; use --help');
const address=new URL(o.base);
if(!['http:','https:'].includes(address.protocol)||address.username||address.password||address.search||address.hash)
  throw new Error('Capture base must be an HTTP(S) project directory');
address.searchParams.set('aoi',o.aoi);address.searchParams.set('profile',o.profile);
const output=resolve(o.out);
await mkdir(dirname(output),{recursive:true});
await mkdir(output,{recursive:false}); // Never overwrite a prior observation.
const bundle=await build({entryPoints:['tools/capture/performance/session.mjs'],bundle:true,format:'iife',
  globalName:'TerrainCapture',write:false});
const software=o.suite==='functional';
const browser=await chromium.launch({headless:software,args:software?
  ['--use-gl=angle','--use-angle=swiftshader','--enable-unsafe-swiftshader']:[]});
let page;
try{
  page=await browser.newPage({viewport:{width:1920,height:1080},deviceScaleFactor:1});
  const errors=[];page.on('pageerror',e=>errors.push(e.message));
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
    const ticks=[];for(let i=0;i<121;i++)ticks.push(await new Promise(requestAnimationFrame));
    const deltas=ticks.slice(1).map((t,i)=>t-ticks[i]).sort((a,b)=>a-b);
    return {renderer:debug?gl.getParameter(debug.UNMASKED_RENDERER_WEBGL):gl.getParameter(gl.RENDERER),
      userAgent:navigator.userAgent,width:innerWidth,height:innerHeight,dpr:devicePixelRatio,
      refreshHz:1000/deltas[Math.floor(deltas.length/2)],cadenceIntervalsMs:deltas,
      visibility:document.visibilityState,surface:v.committedSurface,
      camera:{position:v.camera.position.toArray(),quaternion:v.camera.quaternion.toArray(),
        target:v.controls.target.toArray()},state:v.workbench.getState()};
  });
  if(!software&&/swiftshader|llvmpipe|software/i.test(observed.renderer))throw new Error('Reference renderer is software');
  // Preserve the measured cadence; normalize only a close measured 60 Hz interval.
  const environment={...observed,refreshHz:Math.abs(observed.refreshHz-60)<1?60:observed.refreshHz,
    device:o.device,browser:'Chromium',browserVersion:browser.version(),
    host:{name:hostname(),os:platform(),version:release(),cpu:cpus()[0]?.model},scope:o.suite};
  await page.evaluate(bundle.outputFiles[0].text);
  const captured=await page.evaluate(async({environment,durationMs})=>TerrainCapture.captureSession(window.tilepipe,
    {environment,durationMs,timeoutMs:durationMs+240000}),{environment,durationMs:seconds*1000});
  const result={version:1,kind:'raw-renderer-capture',capturedAt:new Date().toISOString(),
    aoi:o.aoi,profile:o.profile,workload,workloadHash:createHash('sha256').update(JSON.stringify(workload)).digest('hex'),
    scope:o.suite,activeSurfaceId:observed.surface.active_surface_id,errors,...captured,
    timing:seconds?evaluateSustainedTrace(captured.trace):evaluateTimingTrace(captured.trace),
    releaseAcceptance:'unverified: requires frozen content binding, workload/resource checks and reference environment'};
  await writeFile(resolve(output,'capture.json'),JSON.stringify(result)+'\n');
  await page.screenshot({path:resolve(output,'capture.png')});
  console.log(JSON.stringify({output,frames:captured.trace.frames.length,timing:result.timing.status,scope:o.suite}));
  if(errors.length||(!software&&result.timing.status!=='pass'))process.exitCode=1;
}catch(error){
  await writeFile(resolve(output,'failure.json'),JSON.stringify({status:'failed',reason:error.message})+'\n');
  throw error;
}finally{await browser.close();}
