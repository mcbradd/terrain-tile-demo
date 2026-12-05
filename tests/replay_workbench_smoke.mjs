import assert from 'node:assert/strict';
import {chromium} from 'playwright';
const base=process.argv[2]??'http://127.0.0.1:8874/';
const browser=await chromium.launch({headless:true,args:['--enable-unsafe-swiftshader']});
try {
 const page=await browser.newPage({viewport:{width:1440,height:1000}});const errors=[];page.on('pageerror',e=>errors.push(e.message));page.on('console',m=>{if(m.type()==='error') errors.push(m.text());});
 const sample=()=>page.evaluate(()=>{const v=window.tilepipe,r=v.rendererResources(),u=r.terrainGroup.children[0].material.uniforms;return {legacy:r.layersGroup.children.some(o=>r.layersGroup.visible&&o.visible),streams:u.u_showStreams?.value,route:u.u_showRoute?.value,visible:r.replayMarker.visible,position:r.replayMarker.position.toArray(),playing:v.workbench.getState().replayState?.clock.playing};});
 for(const aoi of ['anza_borrego_01','st_helens_01']) {
  const url=new URL(base);url.searchParams.set('aoi',aoi);url.searchParams.set('profile','workstation');await page.goto(url.href);
  await page.waitForFunction(()=>window.tilepipe?.coverage==='settled',null,{timeout:60000});
  const streams=page.getByRole('checkbox',{name:'Streams',exact:true}),marker=page.getByRole('checkbox',{name:'Replay marker',exact:true});
  await streams.check();await page.evaluate(()=>window.tilepipe.layersReady);
  const water=await sample();assert.equal(water.legacy,false);assert.equal(water.streams,1);assert.equal(water.route,0);assert.equal(water.visible,false);
  await streams.uncheck();await marker.check();await page.evaluate(()=>window.tilepipe.layersReady);
  const panel=page.locator('[data-wb-replay]');assert.equal(await panel.evaluate(el=>el.open),true);
  const initial=await sample();assert.equal(initial.playing,false);assert.equal(initial.visible,true);assert.equal(initial.streams,0);assert.equal(initial.route,1);
  const seek=panel.locator('input[type=range]');await seek.fill('5000');await seek.dispatchEvent('input');
  const sought=await sample();assert.notDeepEqual(sought.position,initial.position);
  await panel.getByLabel('Playback speed').selectOption('60');await panel.getByRole('button',{name:'Play',exact:true}).click();
  await page.waitForFunction(p=>window.tilepipe.rendererResources().replayMarker.position.toArray().some((n,i)=>Math.abs(n-p[i])>0.00001),sought.position);
  await panel.getByRole('button',{name:'Pause',exact:true}).click();const paused=await sample();await page.waitForTimeout(250);assert.deepEqual((await sample()).position,paused.position);
  await marker.uncheck();assert.equal((await sample()).visible,false);assert.equal(await page.evaluate(()=>window.tilepipe.rendererResources().layersGroup.visible),false);
  await streams.check();await marker.check();const both=await sample();assert.equal(both.streams,1);assert.equal(both.route,1);assert.equal(both.legacy,false);
  await page.getByRole('radio',{name:'Surface',exact:true}).check();
  const surface=await sample();assert.equal(surface.streams,1);assert.equal(surface.route,1);
  await page.screenshot({path:`build/replay-${aoi}.png`});
  console.log(`PASS ${aoi}: streams only, replay reveal, paused seek, playback, pause, independent visibility`);
 }
 assert.deepEqual(errors,[]);console.log('PASS no browser exceptions');
} finally {await browser.close();}

