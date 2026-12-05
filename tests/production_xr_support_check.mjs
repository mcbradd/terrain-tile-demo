import assert from 'node:assert/strict';
import {launchBrowser} from './verification_browser.mjs';
const base=process.argv[2] ?? 'http://127.0.0.1:8397/';
const browser=await launchBrowser('chromium',{software:true});
try {
 for (const mode of ['unsupported','supported','missing','failed']) {
  const page=await browser.newPage();
  await page.addInitScript(mode=>{
   let calls=0;
   window.supportResolvers=[];
   Object.defineProperty(navigator,'xr',{configurable:true,value:mode==='missing'?undefined:{
    isSessionSupported:async()=>{if(++calls>2)await new Promise(r=>window.supportResolvers.push(r));if(mode==='failed')throw new Error('Probe failed');return mode==='supported';},
    requestSession:async()=>{throw new Error('Must not enter');}
   }});
  },mode);
  await page.goto(base);
  const status=page.locator('#wb-xr-status');
  const support=page.getByRole('status',{name:'Current VR / AR support',exact:true});
  const check=page.getByRole('button',{name:'Check support again',exact:true});
  await check.waitFor();
  await page.waitForFunction(()=>!document.querySelector('[aria-describedby="wb-xr-support wb-xr-status"]').disabled);
  const expected=mode==='failed'?'The browser did not confirm':mode==='supported'?'Check complete: immersive view is available.':'Check complete: VR and AR unavailable.';
  assert.ok((await status.textContent()).includes(expected));
  const value=mode==='supported'?'Available':mode==='failed'?'Not confirmed':'Unavailable';
  assert.equal(await support.textContent(),`VR: ${value} · AR: ${value}`);
  assert.equal(await support.isVisible(),true);
  await check.scrollIntoViewIfNeeded();
  await check.click();
  if(mode!=='missing') {
   assert.equal(await check.isVisible(),true);
   assert.equal(await check.isDisabled(),true);
   assert.match(await status.textContent(),/Checking immersive support/);
   assert.equal(await support.textContent(),'VR: Checking… · AR: Checking…');
   await page.evaluate(()=>window.supportResolvers.splice(0).forEach(resolve=>resolve()));
  }
  await page.waitForFunction(()=>!document.querySelector('[aria-describedby="wb-xr-support wb-xr-status"]').disabled);
  assert.ok((await status.textContent()).includes(expected));
  assert.equal(await check.isVisible(),true);
  assert.equal(await support.textContent(),`VR: ${value} · AR: ${value}`);
  console.log(mode+': visible check button, readable result, retry passed');
  await page.close();
 }
} finally {await browser.close();}
