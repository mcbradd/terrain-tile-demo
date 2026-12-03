import assert from 'node:assert/strict';
import {test} from 'node:test';
import {chromium} from 'playwright';
import {captureUnityCanvas,presentedCanvasProof} from '../integrations/unity/tools/presentation.mjs';

test('a ready marker cannot admit a blank or centered splash screenshot', async t => {
  const browser=await chromium.launch();
  t.after(()=>browser.close());
  const page=await browser.newPage();
  await page.setContent('<canvas width="160" height="160"></canvas>');
  const canvas=page.locator('canvas');
  const frame={revision:3,aoi:'anza_borrego_01',material:'terrain',view:'workbench',grid:'a'.repeat(64)};
  const paint=mode=>canvas.evaluate((node,mode)=>{
    const context=node.getContext('2d');
    context.fillStyle='#202020';
    context.fillRect(0,0,node.width,node.height);
    if(mode==='splash') {
      context.fillStyle='#ccc';
      context.fillRect(45,74,70,14);
    }
    if(mode==='relief') for(let x=24;x<140;x+=4) {
      context.fillStyle=x%8===0?'#626262':'#bbb';
      context.fillRect(x,82,4,58);
    }
  },mode);
  for(const mode of ['blank','splash']) {
    await paint(mode);
    await assert.rejects(presentedCanvasProof(page,await canvas.screenshot(),frame),/splash or blank/);
  }
  await paint('relief');
  const accepted=await presentedCanvasProof(page,await canvas.screenshot(),frame);
  assert.equal(accepted.revision,frame.revision);
  assert.ok(accepted.regions.every(row=>row.p90-row.p10>=16));
});

test('both sides of the canvas capture agree with the requested revision', async t => {
  const browser=await chromium.launch();
  t.after(()=>browser.close());
  const page=await browser.newPage();
  await page.setContent('<canvas id="unity" width="160" height="160"></canvas>');
  const frame={revision:3,aoi:'anza_borrego_01',material:'terrain',view:'workbench',grid:'a'.repeat(64)};
  await page.evaluate(frame=>{
    const canvas=document.getElementById('unity');
    canvas.terrainFrameRevision=frame.revision;
    Object.assign(document.documentElement.dataset,{unityState:'interactive',unityFrame:frame.revision,unityAoi:frame.aoi,
      unityMaterial:frame.material,unityView:frame.view,unityGrid:frame.grid});
    const context=canvas.getContext('2d');
    for(let x=0;x<160;x+=4) {
      context.fillStyle=x%8===0?'#626262':'#bbb';
      context.fillRect(x,0,4,160);
    }
  },frame);
  assert.equal((await captureUnityCanvas(page,frame)).proof.revision,3);
  const pending = revision=>page.locator('#unity').evaluate((canvas,revision)=>{canvas.terrainFrameRevision=revision;},revision);
  await pending(4);
  await assert.rejects(captureUnityCanvas(page,frame),/changed before the canvas capture/);
  await pending(3);
  const interrupted={evaluate:page.evaluate.bind(page),locator:selector=>({async screenshot(options){
    const bytes=await page.locator(selector).screenshot(options);
    await pending(4);
    return bytes;
  }})};
  await assert.rejects(captureUnityCanvas(interrupted,frame),/changed during the canvas capture/);
});
