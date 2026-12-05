import assert from 'node:assert/strict';
import {chromium} from 'playwright';

const base = process.argv[2] ?? 'http://127.0.0.1:8000/';
const browser = await chromium.launch({headless:true,args:['--enable-unsafe-swiftshader']});
try {
  for (const viewport of [{width:390,height:844},{width:1024,height:768}]) {
  const page = await browser.newPage({viewport,hasTouch:true,isMobile:true});
  const errors = [];
  page.on('pageerror',error => errors.push(error.message));
  await page.goto(base);
  await page.waitForFunction(() => window.tilepipe?.coverage === 'settled',null,{timeout:60000});
  await page.waitForTimeout(700);
  const client = await page.context().newCDPSession(page);
  const before = await page.evaluate(() => window.tilepipe.camera.position.toArray());
  const target = await page.evaluate(() => window.tilepipe.controls.target.toArray());
  const startX = Math.round(viewport.width*.5), y = Math.round(viewport.height*.43);
  await client.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x:startX,y}]});
  for (let x=startX+10;x<=startX+80;x+=10) {
    await client.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{x,y}]});
  }
  await client.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
  await page.waitForTimeout(300);
  const after = await page.evaluate(() => window.tilepipe.camera.position.toArray());
  assert.ok(Math.hypot(...after.map((v,i) => v-before[i])) > .01,'one-finger drag rotates the terrain without opening Touch tools');
  assert.equal(await page.evaluate(() => window.tilepipe.workbench.getState().selectedItem),null,'drag does not pick an object');
  assert.deepEqual(await page.evaluate(() => window.tilepipe.controls.target.toArray()),target,'rotation preserves the orbit target');
  const distance = () => page.evaluate(() => window.tilepipe.camera.position.distanceTo(window.tilepipe.controls.target));
  const priorDistance = await distance();
  await client.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{id:1,x:startX-25,y},{id:2,x:startX+25,y}]});
  for(let gap=30;gap<=55;gap+=5) {
    await client.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{id:1,x:startX-gap,y},{id:2,x:startX+gap,y}]});
  }
  await client.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
  await page.waitForTimeout(300);
  assert.ok(await distance() < priorDistance,'two-finger pinch still zooms');
  assert.deepEqual(errors,[]);
  console.log(`PASS ${viewport.width}px touch drag rotates without selecting, preserves target, and pinch zooms`);
  await page.close();
  }
} finally {
  await browser.close();
}
