import assert from 'node:assert/strict';
import {build} from 'esbuild';
import {launchBrowser} from './verification_browser.mjs';

const bundle = await build({entryPoints:['tools/capture/performance/session.mjs'],bundle:true,
  format:'iife',globalName:'TerrainCapture',write:false});
const browser = await launchBrowser('chromium',{software:true});
if (!browser) throw new Error('Required browser unavailable');
try {
  // Exercise all 600 real renderer/query frames without imposing reference-device
  // raster work on the hosted software CPU. Reference captures use their own fixed viewport.
  const page = await browser.newPage({viewport:{width:800,height:600},deviceScaleFactor:1});
  const address=new URL(process.argv[2]);
  address.searchParams.set('profile','mobile_ar');
  await page.goto(address.href);
  await page.waitForFunction(()=>window.tilepipe?.coverage==='settled'&&window.tilepipe.profile==='mobile_ar');
  await page.evaluate(bundle.outputFiles[0].text);
  const result = await page.evaluate(async()=>{
    const viewer=window.tilepipe;
    const dispatch=viewer.workbench.dispatch;
    for (const overlay of ['contours','grid','entities','scatter','streams','state'])
      dispatch({type:'overlay/change',overlay,value:false});
    const gl=viewer.renderer.getContext();
    const expected={context:{aoi:viewer.tile.tile_id,profile:viewer.profile,
      generation:viewer.committedSurface.generation,coverage:'settled'},
      activeSurfaceId:viewer.activeSurfaceId,
      drawingBuffer:{width:gl.drawingBufferWidth,height:gl.drawingBufferHeight,dpr:viewer.renderer.getPixelRatio()}};
    try {
      const capture = await TerrainCapture.captureSession(viewer,{
        environment:{device:'software functional test',browser:navigator.userAgent},
        expected,timeoutMs:90000});
      return {...capture,timerReleased:viewer.gpuTimer===null};
    } catch (error) {
      return {error:{code:error.code,message:error.message,frames:error.capture?.trace.frames.length,
        terminal:error.capture?.terminalSample?.frameId},timerReleased:viewer.gpuTimer===null};
    }
  });
  assert.equal(result.error,undefined,JSON.stringify(result.error));
  assert.equal(result.trace.frames.length,600);
  assert.equal(result.trace.schedule.length,600);
  assert.ok(result.timerReleased);
  assert.equal(new Set(result.trace.schedule.map(s=>s.queryId)).size,600);
  assert.ok(result.trace.frames.every(frame=>frame.intervalMs>0));
  assert.ok(result.samples.every(sample=>sample.mode==='scene' && sample.context.coverage==='settled' &&
    sample.whole.calls>sample.scene.calls && sample.activeSurfaceId===result.samples[0].activeSurfaceId));
  console.log(JSON.stringify({frames:result.trace.frames.length,
    gpuStatus:[...new Set(result.trace.frames.map(frame=>frame.gpuStatus))],
    scope:'Software browser functional capture; not reference performance'}));
} finally {await browser.close();}
