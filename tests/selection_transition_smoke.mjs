import {chromium} from 'playwright';
import assert from 'node:assert/strict';
const browser=await chromium.launch({headless:true,args:['--enable-unsafe-swiftshader']});
try {
 const page=await browser.newPage();await page.goto(process.argv[2]??'http://127.0.0.1:8881/');
 await page.waitForFunction(()=>window.tilepipe?.coverage==='settled',null,{timeout:60000});
 await page.waitForFunction(()=>window.tilepipe.workbench.getState().selectableItems.length>2);
 const result=await page.evaluate(async()=>{
  const v=window.tilepipe,w=v.workbench,items=w.getState().selectableItems.filter(x=>x.origin==='public');
  const select=item=>w.dispatch({type:'selection/change',item});
  select(items[0]);await new Promise(r=>setTimeout(r,700));
  const from=v.controls.target.toArray();select(items.find(x=>x.id!==items[0].id&&!x.aliasOf));
  const immediate=v.controls.target.toArray(),samples=[],start=performance.now();
  await new Promise(resolve=>{function tick(){samples.push({time:performance.now()-start,p:v.controls.target.toArray()});if(performance.now()-start>700)resolve();else requestAnimationFrame(tick);}requestAnimationFrame(tick);});
  const to=v.controls.target.toArray();select(items[0]);select(null);const cleared=v.controls.target.toArray();await new Promise(r=>setTimeout(r,700));
  return {from,immediate,to,samples,cleared,after:v.controls.target.toArray()};
 });
 assert.ok(result.immediate.every((n,i)=>Math.abs(n-result.from[i])<1e-10),'no immediate jump');
 const distance=(a,b)=>Math.hypot(...a.map((v,i)=>v-b[i]));const total=distance(result.from,result.to);assert.ok(total>.0001);
 const moving=result.samples.filter(s=>distance(s.p,result.from)>total*.01&&distance(s.p,result.to)>total*.01);assert.ok(moving.length>=2,'multiple intermediate animation frames');
 const middle=moving.find(s=>s.time>=180&&s.time<=420);assert.ok(middle,'mid-transition frame');
 assert.ok(moving.some(s=>s.time>300),'transition continues beyond the previous 280 ms duration');
 assert.ok(distance(middle.p,result.from)/total>middle.time/560,'fast start leads a linear curve');
 assert.deepEqual(result.after,result.cleared,'clear cancels in-flight movement');
 console.log('PASS feature-to-feature easing, no jump, intermediate frames, fast-out slow-in curve, cancellation');
}finally{await browser.close();}
