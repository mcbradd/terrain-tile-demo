import {chromium} from 'playwright';
import assert from 'node:assert/strict';
const browser=await chromium.launch({headless:true,args:['--enable-unsafe-swiftshader']});
try {
 const page=await browser.newPage();await page.goto(process.argv[2]??'http://127.0.0.1:8881/?profile=mobile_ar&tour=0');
 await page.waitForFunction(()=>window.tilepipe?.coverage==='settled',null,{timeout:60000});
 await page.waitForFunction(()=>window.tilepipe.workbench.getState().selectableItems.length>2);
 await page.waitForTimeout(700);
 const result=await page.evaluate(async()=>{
  const v=window.tilepipe,w=v.workbench,items=w.getState().selectableItems.filter(x=>x.origin==='public');
  const select=item=>w.dispatch({type:'selection/change',item});
  const original=v.controls.target.toArray();
  select(items[0]);await new Promise(r=>setTimeout(r,700));
  const from=v.controls.target.toArray();select(items.find(x=>x.id!==items[0].id&&!x.aliasOf));
  const immediate=v.controls.target.toArray(),samples=[],start=performance.now();
  await new Promise(resolve=>{function tick(){samples.push({time:performance.now()-start,p:v.controls.target.toArray()});if(performance.now()-start>700)resolve();else requestAnimationFrame(tick);}requestAnimationFrame(tick);});
  const to=v.controls.target.toArray();select(null);const cleared=v.controls.target.toArray();
  const returnSamples=[],returnStart=performance.now();
  await new Promise(resolve=>{function tick(){returnSamples.push({time:performance.now()-returnStart,p:v.controls.target.toArray()});if(performance.now()-returnStart>700)resolve();else requestAnimationFrame(tick);}requestAnimationFrame(tick);});
  const after=v.controls.target.toArray(),pan=v.controls.enablePan;
  select(items[0]);await new Promise(r=>setTimeout(r,700));select(null);
  await new Promise(r=>setTimeout(r,180));select(items[0]);await new Promise(r=>setTimeout(r,700));select(null);
  await new Promise(r=>setTimeout(r,700));
  const reselectedReturn=v.controls.target.toArray();
  select(items[0]);await new Promise(r=>setTimeout(r,700));
  const beforeInterrupt=v.controls.target.toArray();
  select(items.find(x=>x.id!==items[0].id&&!x.aliasOf));select(null);
  const interrupted=v.controls.target.toArray();
  await new Promise(r=>setTimeout(r,700));
  return {from,immediate,to,samples,cleared,after,original,returnSamples,pan,reselectedReturn,
    beforeInterrupt,interrupted,interruptedReturn:v.controls.target.toArray()};
 });
 assert.ok(result.immediate.every((n,i)=>Math.abs(n-result.from[i])<1e-10),'no immediate jump');
 const distance=(a,b)=>Math.hypot(...a.map((v,i)=>v-b[i]));const total=distance(result.from,result.to);assert.ok(total>.0001);
 const moving=result.samples.filter(s=>distance(s.p,result.from)>total*.01&&distance(s.p,result.to)>total*.01);assert.ok(moving.length>=2,'multiple intermediate animation frames');
 const middle=moving.find(s=>s.time>=180&&s.time<=420);assert.ok(middle,'mid-transition frame');
 assert.ok(moving.some(s=>s.time>300),'transition continues beyond the previous 280 ms duration');
 assert.ok(distance(middle.p,result.from)/total<middle.time/560,'selection starts slowly and trails a linear curve');
 assert.ok(distance(result.cleared,result.to)<1e-10,'deselection does not jump');
 assert.ok(distance(result.after,result.original)<1e-10,'returns to original map target');
 const returnDistance=distance(result.to,result.original);
 const returnMiddle=result.returnSamples.find(s=>s.time>=180&&s.time<=420);
 assert.ok(returnMiddle,'return animation has intermediate frames');
 const returnProgress=distance(returnMiddle.p,result.to)/returnDistance;
 assert.ok(returnProgress>0&&returnProgress<returnMiddle.time/560,'slow start trails a linear curve');
 assert.equal(result.pan,true,'normal pan controls restored');
 assert.ok(distance(result.reselectedReturn,result.original)<1e-10,'reselection during return preserves original map target');
 assert.ok(distance(result.interrupted,result.beforeInterrupt)<1e-10,'clearing an in-flight selection does not jump');
 assert.ok(distance(result.interruptedReturn,result.original)<1e-10,'clear cancels in-flight feature movement and returns to the map');
 await page.emulateMedia({reducedMotion:'reduce'});
 assert.ok(await page.evaluate(()=>{
   const v=window.tilepipe,w=v.workbench,original=v.controls.target.clone();
   w.dispatch({type:'selection/change',item:w.getState().selectableItems.find(x=>x.origin==='public')});
   w.dispatch({type:'selection/change',item:null});
   return v.controls.target.distanceTo(original)<1e-10&&v.controls.enablePan;
 }),'reduced motion returns immediately');
 console.log('PASS selection and deselection ease-in, original target restoration, rapid reselection, in-flight cancellation, reduced motion');
}finally{await browser.close();}
