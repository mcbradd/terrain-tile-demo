import assert from 'node:assert/strict';
import {launchBrowser} from './verification_browser.mjs';
const browser=await launchBrowser('chromium',{software:true});
try {
 const page=await browser.newPage({viewport:{width:1400,height:900}});
 const errors=[];
 page.on('pageerror',e=>errors.push(String(e)));
 page.on('console',m=>{if(m.type()==='error' && /shader/i.test(m.text())) errors.push(m.text())});
 await page.addInitScript(()=>{
   window.modeCards=[];window.cardInitiallyHidden=false;window.arrivals=[];window.maps=[];window.attention={};
   function observe(){
     const app=window.tilepipe;
     if(app?.workbench){
       for(const node of document.querySelectorAll('.wb-arrived')){
         const key=node.dataset.feature||node.querySelector('input')?.value||'scale';
         if(!window.arrivals.includes(key)) window.arrivals.push(key);
         const record=window.attention[key]??={};
         const control=node.querySelector('input[type="checkbox"],input[type="radio"]');
         const activated=control ? control.checked : app.rise>0;
         if(!activated && getComputedStyle(node).boxShadow.includes('255, 148, 79')) record.glowed=true;
         if(activated && record.glowed) record.followed=true;
       }
       const info=document.querySelector('.wb-base-map-info');
       const selected=document.querySelector('input[name="base-map"]:checked');
       if (!selected && info && getComputedStyle(info).visibility==='hidden') window.cardInitiallyHidden=true;
       if (selected && info && getComputedStyle(info).visibility==='visible' && info.querySelector('p')?.textContent &&
           !window.arrivals.includes('scale')) {
         const card=selected.value+' / '+info.querySelector('h3').textContent;
         if(window.modeCards.at(-1)!==card)window.modeCards.push(card);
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
 await page.waitForFunction(()=>window.maps.join(',').includes('imagery,slope,surface,terrain,imagery'),null,{timeout:180000});
 assert.deepEqual(await page.evaluate(()=>window.arrivals),['terrain','slope','surface','imagery','scale','grid','contours','radar','travel','entities','scatter','streams']);
 assert.equal(await page.evaluate(()=>window.flat),true);
 assert.equal(await page.evaluate(()=>window.cardInitiallyHidden),true);
 assert.deepEqual(await page.evaluate(()=>window.modeCards),['terrain / Terrain','slope / Slope','surface / Surface','imagery / Satellite / aerial']);
 const attention=await page.evaluate(()=>window.attention);
 for(const key of await page.evaluate(()=>window.arrivals))
   assert.ok(attention[key]?.followed,key+' must glow before activation');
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
