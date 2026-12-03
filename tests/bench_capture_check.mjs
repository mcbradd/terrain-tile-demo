import assert from 'node:assert/strict';
import {build} from 'esbuild';
import {launchBrowser} from './verification_browser.mjs';

const bundle = await build({entryPoints:['tools/capture/performance/session.mjs'],bundle:true,
  format:'iife',globalName:'TerrainCapture',write:false});
const browser = await launchBrowser('chromium',{software:true});
if (!browser) throw new Error('Required browser unavailable');
try {
  const page = await browser.newPage({viewport:{width:1920,height:1080},deviceScaleFactor:1});
  await page.goto(process.argv[2]);
  await page.waitForFunction(()=>window.tilepipe?.coverage==='settled');
  await page.evaluate(bundle.outputFiles[0].text);
  const result = await page.evaluate(async()=>{
    const capture = await TerrainCapture.captureSession(window.tilepipe,{
      environment:{device:'software functional test',browser:navigator.userAgent},
      timeoutMs:90000});
    return {...capture,timerReleased:window.tilepipe.gpuTimer===null};
  });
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
