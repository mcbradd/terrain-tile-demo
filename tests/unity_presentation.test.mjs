import assert from 'node:assert/strict';
import {test} from 'node:test';
import {chromium} from 'playwright';
import {presentedCanvasProof} from '../integrations/unity/tools/presentation.mjs';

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
