import assert from 'node:assert/strict';
import {launchBrowser} from './verification_browser.mjs';
const browser=await launchBrowser('chromium',{software:true});
try {
 const page=await browser.newPage({viewport:{width:1400,height:900}});
 const errors=[];
 page.on('pageerror',e=>errors.push(String(e)));
 page.on('console',m=>{if(m.type()==='error' && /shader/i.test(m.text())) errors.push(m.text())});
 await page.addInitScript(()=>{
   window.arrivals=[];window.maps=[];
   function observe(){
     const app=window.tilepipe;
     if(app?.workbench){
       for(const node of document.querySelectorAll('.wb-arrived')){
         const key=node.dataset.feature||node.querySelector('input')?.value||'scale';
         if(!window.arrivals.includes(key)) window.arrivals.push(key);
       }
       const map=app.workbench.getState().baseMap;
       if(window.maps.at(-1)!==map) window.maps.push(map);
       if(app.rise===0 && Number(app.renderer.domElement.style.scale)>0) window.flat=true;
     }
     requestAnimationFrame(observe);
   }
   requestAnimationFrame(observe);
 });
 await page.goto(process.argv[2]);
 await page.waitForFunction(()=>window.maps.join(',').includes('imagery,slope,surface,terrain,imagery'),null,{timeout:60000});
 assert.deepEqual(await page.evaluate(()=>window.arrivals),['terrain','scale','grid','contours','radar','imagery','travel','entities','scatter','streams']);
 assert.equal(await page.evaluate(()=>window.flat),true);
 await page.keyboard.press('Shift');
 await page.waitForFunction(()=>window.tilepipe.intro.rotating===false);
 const scale=page.getByLabel('Terrain vertical scale');
 await scale.selectOption('0');
 assert.equal(await page.evaluate(()=>window.tilepipe.exaggeration),0);
 await scale.selectOption('1.5');
 await page.getByLabel('Place',{exact:true}).selectOption('st_helens_01');
 await page.waitForFunction(()=>window.tilepipe.intro.location==='st_helens_01' && window.tilepipe.intro.rotating && document.querySelector('.wb-introducing'));
 assert.deepEqual(errors,[]);
 console.log('Verified flat footprint, all control arrivals, repeating maps, interruption, flat selector and location restart');
} finally {await browser.close()}
