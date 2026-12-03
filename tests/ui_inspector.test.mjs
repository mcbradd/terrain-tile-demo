import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {extname,relative,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {test} from 'node:test';
const source=fileURLToPath(new URL('../viewer/src/',import.meta.url));
test('inspector preserves selection identity through lazy previews, failures, hiding and disposal',async t=>{
 const {chromium}=await import(process.env.UI_PLAYWRIGHT_MODULE??'playwright');
 const browser=await chromium.launch(process.env.UI_BROWSER_CHANNEL?{channel:process.env.UI_BROWSER_CHANNEL}:{});
 t.after(()=>browser.close());
 const server=createServer(async(req,res)=>{
  const pathname=new URL(req.url,'http://localhost').pathname;
  if(pathname==='/') return res.end('<!doctype html><link rel="stylesheet" href="/ui/scene/inspector.css"><main></main>');
  if(pathname==='/preview.svg') {res.setHeader('Content-Type','image/svg+xml');return res.end('<svg xmlns="http://www.w3.org/2000/svg" width="240" height="140"><rect width="240" height="140" fill="gray"/></svg>');}
  const path=resolve(source,`.${pathname}`);
  if(relative(source,path).startsWith('..')){res.writeHead(404).end();return;}
  try{const bytes=await readFile(path);res.setHeader('Content-Type',extname(path)==='.css'?'text/css':'text/javascript');res.end(bytes);}catch{res.writeHead(404).end();}
 });
 await new Promise(r=>server.listen(0,'127.0.0.1',r));t.after(()=>new Promise(r=>server.close(r)));
 const page=await browser.newPage(); const errors=[];page.on('pageerror',e=>errors.push(e.message));
 await page.goto(`http://127.0.0.1:${server.address().port}/`);
 await page.evaluate(async()=>{
  const {createSelectionInspector}=await import('/ui/scene/inspector.js');
  window.pending=[];window.inspected=[];
  window.items=['Alpha','Beta','Gamma'].map(id=>({id,origin:'public',details:{name:id,type:'Generator',assetId:id,coordinates:'E 12 m',technicalFacts:[['Triangles',42],['Revision','R8']]}}));
  window.inspector=createSelectionInspector(item=>inspector.update(items,item),item=>inspected.push(item.id),{loadPreview:(item,{signal})=>new Promise((resolve,reject)=>pending.push({id:item.id,signal,resolve,reject}))});
  document.querySelector('main').append(inspector.element);inspector.update(items,null);
 });
 await page.getByRole('button',{name:'Alpha',exact:true}).click();
 await page.waitForFunction(()=>pending.length===1);
 await page.getByRole('button',{name:'Beta',exact:true}).click();
 await page.waitForFunction(()=>pending.length===2);
 assert.equal(await page.evaluate(()=>pending[0].signal.aborted),true);
 await page.evaluate(()=>pending[0].resolve({url:'/preview.svg',alt:'Old Alpha'}));
 assert.equal(await page.getByRole('img',{name:'Old Alpha'}).count(),0);
 await page.evaluate(()=>pending[1].resolve({url:'/preview.svg',alt:'Actual Beta',caption:'Released geometry'}));
 await page.getByRole('img',{name:'Actual Beta'}).waitFor();
 assert.equal(await page.getByText('Not recorded',{exact:true}).count(),2);
 const summary=page.getByText('Technical details',{exact:true}); await summary.focus();await page.keyboard.press('Enter');
 assert.equal(await page.locator('details').getAttribute('open'),'');
 assert.equal(await page.getByText('42',{exact:true}).isVisible(),true);
 await page.getByRole('button',{name:'Inspect asset',exact:true}).click();
 assert.deepEqual(await page.evaluate(()=>inspected),['Beta']);
 await page.getByRole('button',{name:'Gamma',exact:true}).click();await page.waitForFunction(()=>pending.length===3);
 await page.evaluate(()=>pending[2].reject(new Error('Missing descriptor')));
 await page.getByText('Preview unavailable',{exact:true}).waitFor();
 assert.equal(await page.getByRole('img').count(),0);
 await page.evaluate(()=>inspector.update(items,items[0],null,{visible:false}));
 assert.equal(await page.evaluate(()=>pending.length),3);
 await page.evaluate(()=>inspector.update(items,items[0],null,{visible:true}));await page.waitForFunction(()=>pending.length===4);
 await page.evaluate(()=>inspector.update(items,items[0],null,{visible:false}));
 assert.equal(await page.evaluate(()=>pending[3].signal.aborted),true);
 await page.evaluate(()=>inspector.update(items,items[0],null,{visible:true}));await page.waitForFunction(()=>pending.length===5);
 await page.evaluate(()=>pending[4].resolve({url:'https://example.com/private.png',alt:'Remote'}));
 await page.getByText('Preview unavailable',{exact:true}).waitFor();
 await page.evaluate(()=>{const selected={id:'Broken',origin:'public',details:{name:'Broken',preview:{url:'/missing.png',alt:'Missing file'}}};inspector.update(items,selected);});
 await page.getByText('Preview unavailable',{exact:true}).waitFor();
 assert.equal(await page.getByRole('img').count(),0);
 await page.evaluate(()=>inspector.update(items,null,'Unavailable'));
 await page.getByText('Selection unavailable in this context',{exact:true}).waitFor();
 assert.equal(await page.getByText('Technical details',{exact:true}).count(),0);
 await page.getByRole('button',{name:'Beta',exact:true}).click();await page.waitForFunction(()=>pending.length===6);
 await page.evaluate(()=>{inspector.dispose();pending[5].resolve({url:'/preview.svg',alt:'Disposed'});});
 assert.equal(await page.evaluate(()=>pending[5].signal.aborted),true);
 assert.equal(await page.getByRole('img').count(),0);assert.deepEqual(errors,[]);
});
