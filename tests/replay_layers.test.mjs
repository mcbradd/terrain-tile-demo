import assert from 'node:assert/strict';
import {test} from 'node:test';
import {build} from 'esbuild';
import {launchBrowser} from './verification_browser.mjs';

async function fixture(t) {
  const browser = await launchBrowser(); t.after(() => browser.close());
  const page = await browser.newPage();
  const bundle = await build({stdin:{contents:`export {default as terrainFrag} from './viewer/src/shaders/terrain.frag.glsl'; export {createLayers} from './viewer/src/layers.js'; export {createReplayPanel} from './viewer/src/ui/scene/replay-panel.js';`,resolveDir:process.cwd()},bundle:true,format:'iife',globalName:'Fixture',loader:{'.glsl':'text'},write:false});
  await page.addScriptTag({content:bundle.outputFiles[0].text}); return page;
}
test('workbench streams and synthetic route have independent visibility and no legacy marker',async t=>{
  const page=await fixture(t);
  const result=await page.evaluate(async()=>{
    window.fetch=async url=>({ok:true,arrayBuffer:async()=>url.endsWith('track')?new Float32Array([0,2,2,10,8,8]).buffer:new Uint16Array([1,1,10,10,65535,65535]).buffer});
    const layers=Fixture.createLayers({rawMaterial:(v,f,uniforms)=>({uniforms,dispose(){}}),srgbHexToLinear:()=>[1,1,1],terrainVert:'',heightAt:()=>0});
    layers.setTile({tile_id:'test',extent_m:10,layers:{streams:{file:'streams'},track:{file:'track',points:2},overlay:{width:8,format:'RG8_UNORM'}}});
    await layers.ensure();
    const terrain={children:[{}]};
    const base = {uniforms:{}};
    layers.apply({layers:true,syntheticRoute:false},terrain,base,Fixture.terrainFrag);
    const streams={marker:layers.group.children[0].visible,streams:terrain.children[0].material.uniforms.u_showStreams?.value,route:terrain.children[0].material.uniforms.u_showRoute?.value};
    layers.apply({layers:false,syntheticRoute:true},terrain,base,Fixture.terrainFrag);
    const route={streams:terrain.children[0].material.uniforms.u_showStreams?.value,route:terrain.children[0].material.uniforms.u_showRoute?.value};
    return {streams,route};
  });
  assert.deepEqual(result,{streams:{marker:false,streams:1,route:0},route:{streams:0,route:1}});
});
test('synthetic replay interpolates while paused seek works and imports retain recorded fixes',async t=>{
  const page=await fixture(t);
  const result=await page.evaluate(async()=>{
    let frame, reportLocalFrame, timeout;
    const imported = new Promise(resolve => {reportLocalFrame = resolve;});
    const panel = Fixture.createReplayPanel(value => {
      frame = value;
      if (value.kind === 'local') reportLocalFrame();
    });
    document.body.append(panel.element);
    const context={aoiId:'test',crs:'EPSG:32611',verticalDatum:'NAVD88',bounds:{x:[0,100],y:[0,100],z:[0,100]}};
    const events=[0,10].map((x,i)=>({timeMs:x*1000,sequence:i,sourceId:'test',entityId:'track',timestamp:new Date(x*1000).toISOString(),payload:{x,y:0,z:x}}));
    panel.updateContext(context,{...context,events});
    const seek=panel.element.querySelector('input[type=range]');seek.value='5000';seek.dispatchEvent(new Event('input'));
    const synthetic={playing:frame.clock.playing,x:frame.position?.x,recorded:frame.selected.payload.x};
    const file=panel.element.querySelector('input[type=file]'); const transfer=new DataTransfer();
    transfer.items.add(new File([JSON.stringify({version:1,aoiId:context.aoiId,crs:context.crs,verticalDatum:context.verticalDatum,units:'m',events:events.map(({timeMs,...event})=>event)})],'replay.json',{type:'application/json'}));
    file.files = transfer.files;
    try {
      file.dispatchEvent(new Event('change'));
      await Promise.race([
        imported,
        new Promise((_, reject) => {
          timeout = setTimeout(() => reject(new Error('Local replay import did not publish a frame')), 5000);
        }),
      ]);
      seek.value = '5000';
      seek.dispatchEvent(new Event('input'));
      return {synthetic, local:{kind:frame.kind, x:frame.position?.x}};
    } finally {
      clearTimeout(timeout);
      panel.dispose();
    }
  });
  assert.deepEqual(result,{synthetic:{playing:false,x:5,recorded:0},local:{kind:'local',x:0}});
});
