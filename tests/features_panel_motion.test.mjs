import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {extname, resolve, relative} from 'node:path';
import {test} from 'node:test';
import {chromium} from 'playwright';

test('Features keeps its toggle size and animates both directions at every breakpoint', async t => {
 const source=resolve('viewer/src');
 const server=createServer(async(req,res)=>{
  const file=resolve(source,'.'+new URL(req.url,'http://localhost').pathname);
  if(relative(source,file).startsWith('..')) return res.writeHead(404).end();
  try {res.setHeader('Content-Type',{'.js':'text/javascript','.css':'text/css','.html':'text/html'}[extname(file)]??'text/plain');res.end(await readFile(file));}
  catch {res.writeHead(404).end();}
 });
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 t.after(()=>new Promise(r=>server.close(r)));
 const browser=await chromium.launch({args:['--enable-unsafe-swiftshader']});t.after(()=>browser.close());
 for(const [width,height] of [[1440,900],[1024,768],[390,844],[320,568],[844,390],[568,320]]) {
  const page=await browser.newPage({viewport:{width,height},hasTouch:width<1200});
  await page.goto(process.env.FEATURE_MOTION_URL??`http://127.0.0.1:${server.address().port}/ui/gallery.html`);
  const toggle=page.locator('[data-feature-toggle]'),panel=page.locator('#workbench-detail');
  await toggle.waitFor({state:'attached'});
  assert.equal(await page.getByRole('button',{name:'Features',exact:true}).count(),0);
  assert.equal(await page.locator('.wb-scene-controls [data-feature-toggle]').count(),0);
  if(process.env.FEATURE_MOTION_URL) await page.waitForFunction(()=>window.tilepipe?.coverage==='settled',null,{timeout:60000});
  await page.evaluate(async()=>{await Promise.all(document.getAnimations().map(a=>a.finished.catch(()=>{})));});
  // Invoke the same click handlers without Playwright waiting for moving controls to settle.
  if(await toggle.getAttribute('aria-expanded')==='true') {
   await toggle.evaluate(e=>e.click());await panel.waitFor({state:'hidden'});
  }
  const size=()=>toggle.evaluate(e=>{const s=getComputedStyle(e);return [s.width,s.height];});
  if(height<=480) await page.locator('.wb-help > summary').click();
  if(process.env.FEATURE_MOTION_URL) {
   await page.evaluate(()=>window.dispatchEvent(new Event('pointerdown')));
   await page.waitForTimeout(400);
  }
  const cameraState=()=>page.evaluate(()=>{
   const v=window.tilepipe;
   return v ? [...v.camera.position.toArray(),...v.camera.quaternion.toArray(),...v.camera.projectionMatrix.elements,
    ...v.controls.target.toArray(),v.renderer.domElement.width,v.renderer.domElement.height] : null;
  });
  const cameraBefore=await cameraState();
  const before=await size();
  const canvas=page.locator('canvas').first();
  const mapBefore=await canvas.boundingBox();
  const opening=await toggle.evaluate(control=>{
   const e=document.querySelector('#workbench-detail');
   getComputedStyle(e).transform;control.click();getComputedStyle(e).transform;
   const a=e.getAnimations().find(a=>a.transitionProperty==='transform');
   if(!a) return null;
   a.pause();a.currentTime=100;
   const result={transform:getComputedStyle(e).transform,inert:e.inert};
   const canvas=document.querySelector('canvas');
   const rect=canvas.getBoundingClientRect();
   result.map={x:rect.x,y:rect.y,width:rect.width,height:rect.height};
   a.finish();return result;
  });
  assert.ok(opening,`${width}x${height}: opening animation exists`);
  assert.notEqual(opening.transform,'matrix(1, 0, 0, 1, 0, 0)');
  assert.equal(opening.inert,false);
  assert.deepEqual(opening.map,mapBefore,`${width}x${height}: map stays fixed during opening`);
  await page.evaluate(async()=>{await Promise.all(document.getAnimations().map(a=>a.finished.catch(()=>{})));});
  assert.deepEqual(await canvas.boundingBox(),mapBefore,`${width}x${height}: map stays fixed when open`);
  if(height>480) assert.deepEqual(await size(),before,'toggle dimensions do not change');
  await page.screenshot({path:`build/features-inspection/motion-${width}x${height}.png`});
  const close=height<=480?page.getByRole('button',{name:'Back',exact:true}):toggle;
  const closing=await close.evaluate(control=>{
   const e=document.querySelector('#workbench-detail');
   getComputedStyle(e).transform;control.click();getComputedStyle(e).transform;
   const a=e.getAnimations().find(a=>a.transitionProperty==='transform');
   if(!a) return null;
   a.pause();a.currentTime=90;
   const result={transform:getComputedStyle(e).transform,display:getComputedStyle(e).display,inert:e.inert};
   const rect=document.querySelector('canvas').getBoundingClientRect();
   result.map={x:rect.x,y:rect.y,width:rect.width,height:rect.height};
   a.finish();return result;
  });
  assert.deepEqual(closing?.map,mapBefore,`${width}x${height}: map stays fixed during closing`);
  assert.ok(closing,`${width}x${height}: closing animation exists`);
  assert.notEqual(closing.display,'none','panel stays rendered during exit');
  assert.notEqual(closing.transform,'matrix(1, 0, 0, 1, 0, 0)');
  assert.equal(closing.inert,true,'closing controls cannot receive focus');
  await panel.waitFor({state:'hidden'});
  assert.deepEqual(await canvas.boundingBox(),mapBefore,`${width}x${height}: map stays fixed after closing`);
  const cameraAfter=await cameraState();
  if(cameraBefore) assert.ok(cameraBefore.every((n,i)=>Math.abs(n-cameraAfter[i])<1e-8),`${width}x${height}: camera and drawing buffer do not move`);
  await toggle.evaluate(e=>{e.click();e.click();e.click();});
  await page.evaluate(async()=>{await Promise.all(document.getAnimations().map(a=>a.finished.catch(()=>{})));});
  assert.equal(await panel.evaluate(e=>e.hidden||e.inert),false,'rapid reversal leaves an interactive open panel');
  await page.emulateMedia({reducedMotion:'reduce'});
  await close.evaluate(e=>e.click());
  assert.equal(await panel.evaluate(e=>getComputedStyle(e).display),'none');
  assert.equal(await panel.evaluate(e=>e.getAnimations().length),0);
  assert.equal(await page.locator('.wb-shell').evaluate(e=>e.scrollWidth<=e.clientWidth),true,`${width}x${height}: no overflow`);
  await page.close();
 }
});
