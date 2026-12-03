// Record allocation IDs from the exact frozen renderer without collecting timing.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {parseArgs} from 'node:util';
import {build} from 'esbuild';
import {chromium} from 'playwright';
import {DEFAULT_VIEW,createCamera,resetView} from '../../viewer/src/camera.js';
import {bindCaptureBrowser,validateBinding,verifyServedRuntime} from '../capture/performance/content_binding.mjs';
import {REFERENCE_LAYOUT} from '../capture/performance/reference_environment.mjs';
import {prepareWorkbench} from '../capture/performance/workbench_setup.mjs';
import {shortWorkloadMatrix} from '../capture/performance/workloads.mjs';

const {values} = parseArgs({options:{base:{type:'string'},manifest:{type:'string'},'manifest-sha256':{type:'string'},
  'checker-hash':{type:'string'},inputs:{type:'string'},out:{type:'string'}}});
for(const key of ['base','manifest','manifest-sha256','checker-hash','inputs','out'])
  if(!values[key]) throw new Error('Use --base, --manifest, --manifest-sha256, --checker-hash, --inputs and --out');
const base = new URL(values.base);
assert(['http:','https:'].includes(base.protocol) && base.pathname.endsWith('/') &&
  !base.search && !base.hash && !base.username && !base.password,'Use the frozen HTTP(S) project directory');
const manifestBytes = await readFile(values.manifest);
assert.equal(createHash('sha256').update(manifestBytes).digest('hex'),values['manifest-sha256']);
const manifest = JSON.parse(manifestBytes);
const binding = validateBinding(manifest,manifest.content_id,values['checker-hash'],values['manifest-sha256']);
const inputs = JSON.parse(await readFile(values.inputs,'utf8'));
assert.deepEqual(Object.keys(inputs).sort(),['disposal','experience','iteration','reference','schema']);
assert.equal(inputs.schema,1);
const output = resolve(values.out);
await mkdir(output);
const {viewport,drawingBuffer} = REFERENCE_LAYOUT;
function authoredPose(cssSize) {
  const camera=createCamera(cssSize.width/cssSize.height);
  resetView(camera);
  return {position:camera.position.toArray(),quaternion:camera.quaternion.toArray(),
    projection:[...camera.projectionMatrix.elements],target:DEFAULT_VIEW.target};
}

async function fetchBytes(url,limit){
  const response = await fetch(url,{cache:'no-store',redirect:'error',signal:AbortSignal.timeout(60_000)});
  if(!response.ok) throw new Error('Cannot verify frozen setup response: '+response.status);
  const chunks=[]; let bytes=0;
  for await(const chunk of response.body){
    bytes+=chunk.length;
    if(bytes>limit) throw new Error('Frozen setup response exceeds its bound');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

const before = await verifyServedRuntime(base,binding,fetchBytes);
const bundle = await build({stdin:{resolveDir:process.cwd(),contents:
  "export {createResourceInventory} from './viewer/src/resource_inventory.js';"},
  bundle:true,format:'iife',globalName:'TerrainSetup',write:false});
const browser = await chromium.launch({args:['--use-gl=angle','--use-angle=swiftshader','--enable-unsafe-swiftshader']});
const cases=[];
try{
  for(const work of shortWorkloadMatrix()){
    const context=await browser.newContext({viewport:{width:viewport.width,height:viewport.height},
      deviceScaleFactor:viewport.dpr,serviceWorkers:'block'});
    const page=await context.newPage();
    const bound=bindCaptureBrowser(page,base,binding);
    const errors=[], requests=[];
    page.on('request',request=>requests.push(new URL(request.url()).pathname));
    page.on('pageerror',error=>errors.push(error.message));
    try{
      const address=new URL(base);
      address.searchParams.set('aoi',work.aoi);
      address.searchParams.set('profile',work.profile);
      await prepareWorkbench(page,address,work);
      await bound.beginTiming(work.aoi);
      const finalPreparationRequest=requests.length;
      await page.evaluate(bundle.outputFiles[0].text);
      const frames=await page.evaluate(() => new Promise((resolve,reject)=>{
        const viewer=window.tilepipe, inventory=TerrainSetup.createResourceInventory(),frames=[];
        if(viewer.resourceCapture) throw new Error('Resource collector already occupied');
        viewer.resourceCapture=inventory;
        const finish=(error)=>{
          clearTimeout(timeout); unsubscribe();
          viewer.resourceCapture=null; inventory.dispose();
          error ? reject(error) : resolve(frames);
        };
        const timeout=setTimeout(()=>finish(new Error('Setup renderer did not draw three frames')),10_000);
        const unsubscribe=viewer.observeFrames(frame=>{
          const {context,viewport,drawingBuffer,camera,resources,effective,entities,activeSurfaceId}=frame;
          const {width,height}=viewer.renderer.domElement.getBoundingClientRect();
          frames.push({context,viewport,drawingBuffer,camera,resources,effective,entities,activeSurfaceId,cssSize:{width,height}});
          if(frames.length===3) finish();
        });
      }));
      const responses=bound.endTiming();
      assert.equal(responses.duringTimingRequests,0,'Setup inventory overlapped requests: '+requests.slice(finalPreparationRequest).join(', '));
      assert.deepEqual(errors,[]);
      const pose=authoredPose(frames[0].cssSize);
      for(const frame of frames){
        assert.deepEqual(frame.context,{aoi:work.aoi,profile:work.profile,generation:1,coverage:'settled'});
        assert.deepEqual(frame.drawingBuffer,drawingBuffer);
        assert.deepEqual(frame.cssSize,frames[0].cssSize);
        assert.equal(Math.floor(frame.cssSize.width*viewport.dpr),drawingBuffer.width);
        assert.equal(Math.floor(frame.cssSize.height*viewport.dpr),drawingBuffer.height);
        assert.deepEqual(frame.viewport,{width:viewport.width,height:viewport.height});
        assert.equal(frame.resources.status,'current',JSON.stringify(frame.resources.errors));
        assert.deepEqual(frame.resources.inventory,frames[0].resources.inventory);
        for(const [field,vector] of Object.entries(pose))
          assert(frame.camera[field].every((actual,index)=>Math.abs(actual-vector[index])<1e-8),'Frame disagrees with the authored reset camera '+field);
        assert.equal(frame.effective.baseMap,work.workload.baseMap);
        assert.equal(frame.effective.display,work.workload.display==='opaque'?'flat-opaque':'optical-additive');
        assert.equal(frame.effective.debug,'none');
        assert.deepEqual(Object.entries(frame.effective.overlays).filter(([,visible])=>visible).map(([id])=>id).sort(),
          [...work.workload.overlays].sort());
        assert.equal(frame.entities.length,work.workload.heroCount);
      }
      const frame=frames[0];
      cases.push({caseId:work.caseId,generation:frame.context.generation,camera:pose,resourceInventory:frame.resources.inventory});
      await writeFile(resolve(output,work.caseId.replaceAll('/','-')+'.json'),
        JSON.stringify({caseId:work.caseId,frames,browserResponses:responses.files})+'\n',{flag:'wx'});
      console.log(work.caseId);
    }catch(error){
      throw new Error(work.caseId+': '+error.message,{cause:error});
    }finally{bound.dispose();await context.close();}
  }
  const after=await verifyServedRuntime(base,binding,fetchBytes);
  assert.deepEqual(before,after);
  await writeFile(resolve(output,'setup-scope.json'),JSON.stringify({kind:'untimed-frozen-software-inventory',
    browserVersion:browser.version(),before,after,cases:cases.length})+'\n',{flag:'wx'});
  await writeFile(resolve(output,'reference-setup.json'),JSON.stringify({...inputs,cases},null,2)+'\n',{flag:'wx'});
}finally{await browser.close();}
