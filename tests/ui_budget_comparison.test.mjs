import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {extname,relative,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {test} from 'node:test';
const source=fileURLToPath(new URL('../viewer/src/',import.meta.url));
test('compact comparison keeps all presets visible and fences retained AOI actions',async t=>{
 const {chromium}=await import(process.env.UI_PLAYWRIGHT_MODULE??'playwright');
 const browser=await chromium.launch(process.env.UI_BROWSER_CHANNEL?{channel:process.env.UI_BROWSER_CHANNEL}:{});t.after(()=>browser.close());
 const server=createServer(async(req,res)=>{
  const pathname=new URL(req.url,'http://localhost').pathname;
  if(pathname==='/')return res.end('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/ui/theme.css"><link rel="stylesheet" href="/ui/components/components.css"><link rel="stylesheet" href="/ui/scene/workbench.css"><link rel="stylesheet" href="/ui/scene/budget-comparison.css"><main style="width:288px;margin:8px"></main>');
  const path=resolve(source,`.${pathname}`);if(relative(source,path).startsWith('..')){res.writeHead(404).end();return;}
  try{const bytes=await readFile(path);res.setHeader('Content-Type',extname(path)==='.css'?'text/css':'text/javascript');res.end(bytes);}catch{res.writeHead(404).end();}
 });await new Promise(r=>server.listen(0,'127.0.0.1',r));t.after(()=>new Promise(r=>server.close(r)));
 const page=await browser.newPage({viewport:{width:320,height:568}});await page.goto(`http://127.0.0.1:${server.address().port}/`);
 await page.evaluate(async()=>{
  const {createBudgetComparison}=await import('/ui/scene/budget-comparison.js');
  window.calls=[];window.rows=['workstation','integrated_laptop','mobile_ar'].map((profile,i)=>({profile,triangles:200000-i*70000,encodedBytes:2500000-i*500000,error:.5+i,target:4-i,drawLimit:40-i*10,textureLimit:33554432}));
  window.scene={comparisons:[rows[1],rows[2],rows[0]],comparisonContext:{aoi:'A',generation:1,activeSurfaceId:'surface-a'}};window.state={aoi:'A',contentProfile:'integrated_laptop',contextRequest:{status:'ready'},renderedContext:{aoi:'A',generation:1,activeSurfaceId:'surface-a',contentProfile:'integrated_laptop',coverage:'settled'},inputCapabilities:{}};
  window.comparison=createBudgetComparison({onUse:(...args)=>calls.push(['use',...args]),onEvidence:(...args)=>calls.push(['evidence',...args]),placeLabels:{A:'Alpha',B:'Beta'}});
  document.querySelector('main').append(comparison.element);comparison.update(scene,state);
 });
 await page.getByText('Compare budgets',{exact:true}).click();
 const points=page.getByRole('group',{name:'Reference budget presets'});
 assert.equal(await points.getByRole('button').count(),3);
 assert.deepEqual(await points.getByRole('button').evaluateAll(nodes=>nodes.map(node=>node.getAttribute('aria-label'))),['Workstation reference','Laptop reference','Mobile AR reference']);
 assert.match(await page.locator('.wb-budget-place').innerText(),/Warning boundary: 4 px/);
 const rects=await points.getByRole('button').evaluateAll(nodes=>nodes.map(n=>n.getBoundingClientRect().toJSON()));
 assert.ok(rects.every(r=>r.width>=44 && r.height>=44 && r.left>=0 && r.right<=320));
 assert.ok(Math.max(...rects.map(r=>r.top))-Math.min(...rects.map(r=>r.top))<1);
 assert.equal(await page.getByRole('region',{name:'Selected reference budget'}).count(),1);
 await page.getByRole('button',{name:'Mobile AR reference',exact:true}).click();
 await page.getByRole('button',{name:'Use Mobile AR',exact:true}).click();
 await page.getByRole('button',{name:'Evidence for Mobile AR',exact:true}).click();
 assert.deepEqual(await page.evaluate(()=>calls),[['use','A','mobile_ar'],['evidence','A','mobile_ar']]);
 await page.evaluate(()=>{state={...state,aoi:'B',contextRequest:{status:'loading'}};comparison.update(scene,state);});
 assert.match(await page.locator('.wb-budget-place').innerText(),/Retained reference for Alpha.*Waiting for Beta/);
 assert.equal(await page.getByRole('button',{name:'Use Mobile AR',exact:true}).isDisabled(),true);
 assert.equal(await page.getByRole('button',{name:'Evidence for Mobile AR',exact:true}).isDisabled(),true);
 await page.evaluate(()=>{state={...state,contextRequest:{status:'failed'}};comparison.update(scene,state);});
 assert.equal(await page.getByRole('button',{name:'Use Mobile AR',exact:true}).isDisabled(),true);
 await page.evaluate(()=>{state={...state,inputCapabilities:{touch:true},contextRequest:{status:'ready'},renderedContext:{aoi:'B',generation:2,activeSurfaceId:'surface-b',contentProfile:'integrated_laptop',coverage:'settled'}};scene={comparisonContext:{aoi:'B',generation:2,activeSurfaceId:'surface-b'},comparisons:rows.map(r=>({...r,error:r.error+.2}))};comparison.update(scene,state);});
 await page.getByRole('button',{name:'Previous reference budget'}).click();
 assert.equal(await page.getByRole('button',{name:'Laptop reference',exact:true}).getAttribute('aria-pressed'),'true');
 assert.match(await page.locator('.wb-budget-detail').innerText(),/Active profile: settled.*nominal references/);
 await page.getByRole('button',{name:'Use Laptop',exact:true}).click();
 assert.deepEqual(await page.evaluate(()=>calls.at(-1)),['use','B','integrated_laptop']);
 const next=page.getByRole('button',{name:'Next reference budget'});await next.focus();await page.keyboard.press('Enter');
 assert.equal(await page.getByRole('button',{name:'Mobile AR reference',exact:true}).getAttribute('aria-pressed'),'true');
 assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
 const mutations=await page.evaluate(async()=>{
  const records=[];const observer=new MutationObserver(rows=>records.push(...rows));observer.observe(comparison.element,{subtree:true,childList:true,attributes:true,characterData:true});
  comparison.update(scene,state);comparison.update({...scene,comparisons:scene.comparisons.map(row=>({...row}))},state);await new Promise(requestAnimationFrame);observer.disconnect();return records.length;
 });assert.equal(mutations,0,'equal replacement rows must not rewrite comparison controls');
 await page.evaluate(()=>{
  state={...state,aoi:'C',renderedContext:{...state.renderedContext,aoi:'C',generation:3,activeSurfaceId:'surface-c'}};
  scene={comparisonContext:{aoi:'B',generation:2,activeSurfaceId:'surface-b'},comparisons:rows.map(row=>({...row,error:9.25}))};
  comparison.update(scene,state);
 });
 assert.match(await page.locator('.wb-budget-place').innerText(),/Retained reference for Beta.*Current scene: C/);
 assert.equal(await page.getByRole('button',{name:'Use Mobile AR',exact:true}).isDisabled(),true);
 assert.equal(await page.getByRole('button',{name:'Evidence for Mobile AR',exact:true}).isDisabled(),true);
 assert.match(await page.locator('.wb-budget-detail').innerText(),/Reference context does not match/);
 assert.deepEqual(await page.evaluate(()=>calls.at(-1)),['use','B','integrated_laptop']);
 for (const context of [{aoi:'C',generation:2,activeSurfaceId:'surface-c'},{aoi:'C',generation:3,activeSurfaceId:'old-surface'}]) {
  await page.evaluate(comparisonContext=>comparison.update({comparisons:rows,comparisonContext},state),context);
  assert.equal(await page.getByRole('button',{name:'Use Mobile AR',exact:true}).isDisabled(),true);
 }
 await page.evaluate(()=>comparison.update({comparisons:rows},state));
 assert.equal(await page.locator('.wb-budget-place').innerText(),'Reference origin unavailable. Warning boundary: 4 px.');
 assert.equal(await page.getByRole('button',{name:'Use Mobile AR',exact:true}).isDisabled(),true);
});
