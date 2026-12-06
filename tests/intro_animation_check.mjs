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
           !window.arrivals.includes('grid')) {
         const card=selected.value+' / '+info.querySelector('h3').textContent;
         if(window.modeCards.at(-1)!==card)window.modeCards.push(card);
       }
       const map=app.workbench.getState().baseMap;
       if(window.maps.at(-1)!==map) window.maps.push(map);
       const scale=document.querySelector('[aria-label="Terrain vertical scale"]');
       const reset=document.querySelector('.wb-map-actions > button:first-child');
       if(window.arrivals.length===1 && !selected && scale && reset &&
           getComputedStyle(scale.closest('label')).display==='none' && getComputedStyle(reset).visibility==='hidden') window.controlsInitiallyHidden=true;
       if(selected?.value==='terrain' && app.rise>0 && app.rise<1 && scale && reset &&
           getComputedStyle(scale.closest('label')).display!=='none' && getComputedStyle(reset).visibility==='visible' &&
           Math.abs(parseFloat(scale.selectedOptions[0]?.textContent)-1.5*app.rise)<0.006) window.sharedRise=true;
     }
     requestAnimationFrame(observe);
   }
   requestAnimationFrame(observe);
 });
 await page.goto(process.argv[2]);
 await page.waitForFunction(()=>window.maps.join(',').includes('imagery,slope,surface,terrain,imagery'),null,{timeout:180000});
 assert.deepEqual(await page.evaluate(()=>window.arrivals),['terrain','scale','slope','surface','imagery','grid','contours','radar','travel','entities','scatter','streams']);
 assert.equal(await page.evaluate(()=>window.controlsInitiallyHidden),true);
 assert.equal(await page.evaluate(()=>window.sharedRise),true);
 assert.equal(await page.evaluate(()=>window.cardInitiallyHidden),true);
 assert.deepEqual(await page.evaluate(()=>window.modeCards),['terrain / Terrain','slope / Slope','surface / Surface','imagery / Satellite / aerial']);
 const attention=await page.evaluate(()=>window.attention);
 for(const key of await page.evaluate(()=>window.arrivals))
   if(key!=='scale') assert.ok(attention[key]?.followed,key+' must glow before activation');
 await page.keyboard.press('Shift');
 await page.waitForFunction(()=>window.tilepipe.intro.rotating===false);
 const showFeatures=page.getByRole('button',{name:'Show features',exact:true});
 if (await showFeatures.isVisible()) await showFeatures.click();
 const replay=page.getByRole('button',{name:'Replay Intro',exact:true});
 const reset=page.getByRole('button',{name:'Reset map layers',exact:true});
 const [left,right]=await Promise.all([reset.boundingBox(),replay.boundingBox()]);
 assert.equal(left.y,right.y);
 assert.ok(right.x >= left.x + left.width);
 await replay.click();
 await page.waitForFunction(()=>window.tilepipe.intro.rotating && window.tilepipe.intro.rise === 0 &&
   document.querySelector('.wb-introducing') && !document.querySelector('.wb-arrived'));
 await page.waitForFunction(()=>window.tilepipe.intro.rise > 0 && document.querySelector('[data-intro-terrain-active]'));
 await page.keyboard.press('Shift');
 await page.waitForFunction(()=>!window.tilepipe.intro.rotating);
 const scale=page.getByLabel('Terrain vertical scale');
 await scale.selectOption('0');
 assert.equal(await page.evaluate(()=>window.tilepipe.exaggeration),0);
 await scale.selectOption('1.5');
 await page.getByLabel('Place',{exact:true}).selectOption('st_helens_01');
 await page.waitForFunction(()=>window.tilepipe.intro.location==='st_helens_01' && window.tilepipe.intro.rotating && document.querySelector('.wb-introducing'));
 assert.deepEqual(errors,[]);
 console.log('Verified shared terrain rise, scale readout and reset reveal, all control arrivals, repeating maps, interruption, flat selector and location restart');
} finally {await browser.close()}
