import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdir,writeFile} from 'node:fs/promises';
import {dirname,resolve} from 'node:path';
import {parseArgs} from 'node:util';
import {launchBrowser} from './verification_browser.mjs';
import {assetDisplayName} from '../viewer/src/ui/assets/files.js';

const {values}=parseArgs({options:{base:{type:'string'},out:{type:'string'},browser:{type:'string',default:'chromium'},widths:{type:'string',default:'1440,390,320'}}});
if(!values.base || !values.out) throw new Error('Usage: node tests/assets_live_check.mjs --base <project URL> --out <receipt.json> [--browser chromium|chrome|edge|firefox]');
const base=new URL(values.base);
if(!base.pathname.endsWith('/')) throw new Error('--base must end in /');
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const receipt={schema:1,kind:'assets-functional-browser',base:base.href,startedAt:new Date().toISOString(),
  scope:'Functional software-browser verification, not reference-device performance',status:'running',checks:[],viewports:[]};
const checked=new Map();
async function download(href,digest) {
  const url=new URL(href,base);
  assert.equal(url.origin,base.origin,'Published download must stay on project origin');
  assert.ok(url.pathname.startsWith(base.pathname),'Published download must stay below project base');
  let result=checked.get(url.href);
  if(!result) {
    const response=await fetch(url,{signal:AbortSignal.timeout(30000)});
    assert.equal(response.ok,true,`Download unavailable: ${url.href} (${response.status})`);
    const bytes=Buffer.from(await response.arrayBuffer());
    result={bytes,digest:sha(bytes)};checked.set(url.href,result);
  }
  if(digest) assert.equal(result.digest,digest,`Download digest differs: ${url.href}`);
  return result.bytes;
}
async function json(path) {return JSON.parse(await download(new URL(path,base)));}
let browser;
let activePage;
try {
  const [catalog,revisions]=await Promise.all([json('data/entities/library.json'),json('data/entities/revisions.json')]);
  const rows=catalog.entities;
  assert.equal(rows.length,8,'Expected complete eight-asset catalog');
  const current=revisions.assets.filter(row=>row.current);
  assert.equal(current.length,rows.length);
  const descriptors=new Map();
  for(const row of rows) descriptors.set(row.id,JSON.parse(await download(new URL('data/entities/'+row.entity_json,base),row.content_sha256)));
  receipt.checks.push('Eight catalog descriptors match their published SHA-256 digests');
  browser=await launchBrowser(values.browser,{software:true});
  assert.ok(browser,'Requested browser unavailable');
  receipt.browser={name:values.browser,version:browser.version()};
  const viewports=values.widths.split(',').map(Number).map(width=>({width,height:width>=1000?900:width>=390?844:568}));
  assert.ok(viewports.every(({width})=>Number.isInteger(width)&&width>=320&&width<=3000),'Invalid viewport width');
  for(const viewport of viewports) {
    const result={viewport,assets:[],pageErrors:[],failedAssetRequests:[]};receipt.viewports.push(result);
    const page=await browser.newPage({viewport,hasTouch:viewport.width<500});
    activePage=page;
    page.setDefaultTimeout(20000);
    page.on('pageerror',error=>result.pageErrors.push(error.message));
    page.on('response',response=>{
      if(response.status()>=400 && /\/data\/(entities|asset-evidence)\//.test(new URL(response.url()).pathname))
        result.failedAssetRequests.push({url:response.url(),status:response.status()});
    });
    await page.goto(new URL('library/',base).href,{waitUntil:'domcontentloaded',timeout:45000});
    const search=page.getByRole('searchbox',{name:'Search assets'});
    await search.waitFor();
    await page.getByRole('button',{name:'Load revision filters'}).click();
    await page.getByText('Revision filters available',{exact:true}).waitFor();
    const cards=page.locator('.wb-asset-grid .wb-asset-card');
    assert.equal(await cards.count(),rows.length);
    await search.fill('no_such_asset_918273');
    await page.getByText('No matching assets',{exact:true}).waitFor();
    await search.clear();
    for(const [label,key] of [['Lifecycle','status'],['Compatibility','compatibility'],['Tag','tags']]) {
      const filter=page.getByLabel(label,{exact:true});
      const options=await filter.locator('option').evaluateAll(nodes=>nodes.map(node=>node.value).filter(Boolean));
      for(const value of options) {
        await filter.selectOption(value);
        const expected=current.filter(row=>key==='tags'?row.tags.includes(value):key==='compatibility'?
          (row.compatibility.scene?'Scene-compatible':'Inspection only')===value:row.status===value);
        assert.equal(await cards.count(),expected.length,`${label}: ${value}`);
      }
      if(options.length) await filter.selectOption('');
    }
    for(const row of rows) {
      const descriptor=descriptors.get(row.id);
      const revision=current.find(item=>item.id===row.id);
      const title=assetDisplayName(row.id,revision.title??row.name);
      await search.fill(row.id);
      assert.equal(await cards.count(),1,`Search by ${row.id}`);
      await page.getByRole('button',{name:'Inspect '+title,exact:true}).click();
      const item={id:row.id,schema:descriptor.schema,lods:[],tabs:[]};result.assets.push(item);
      if(descriptor.schema===2) {
        const canvas=page.locator('.wb-studio-canvas');
        await page.locator('.wb-studio-canvas[data-lod="0"]').waitFor();
        for(const lod of descriptor.lods) {
          await page.getByLabel('LOD',{exact:true}).selectOption(String(lod.n));
          await page.locator(`.wb-studio-canvas[data-lod="${lod.n}"]`).waitFor();
          item.lods.push(lod.n);
        }
        await page.getByLabel('LOD',{exact:true}).selectOption('auto');
        await page.locator('.wb-studio-canvas[data-lod="0"]').waitFor();
        for(const tab of ['Material','Geometry','Evidence']) {
          await page.getByRole('tab',{name:tab,exact:true}).click();
          assert.equal(await page.getByRole('tab',{name:tab,exact:true}).getAttribute('aria-selected'),'true');
          assert.equal(await page.getByRole('tabpanel').count(),1);item.tabs.push(tab);
        }
        await page.getByRole('tab',{name:'Material',exact:true}).click();
        const channels=page.getByLabel('Diagnostic channel');
        for(const channel of await channels.locator('option').evaluateAll(nodes=>nodes.map(node=>node.value))) await channels.selectOption(channel);
        await channels.selectOption('material');
        await page.getByLabel('Background',{exact:true}).selectOption('tabletop');
        await page.getByLabel('Background',{exact:true}).selectOption('studio');
        const orbit = page.locator('.wb-studio-rotation').nth(0);
        const light = page.locator('.wb-studio-rotation').nth(1);
        await page.locator('canvas[data-lighting="daylight"]').waitFor();
        assert.equal(await orbit.textContent(), 'Pause rotation');
        assert.equal(await light.textContent(), 'Pause Light Rotation');
        const bounds = control => control.evaluate(node => ({
          x: node.offsetLeft, y: node.offsetTop, width: node.offsetWidth, height: node.offsetHeight,
        }));
        const orbitBounds = await bounds(orbit);
        const lightBounds = await bounds(light);
        assert.equal(orbitBounds.width, lightBounds.width);
        assert.equal(orbitBounds.height, lightBounds.height);
        await orbit.click();
        await light.click();
        assert.equal(await orbit.textContent(), 'Start rotation');
        assert.equal(await light.textContent(), 'Start Light Rotation');
        assert.deepEqual(await bounds(orbit), orbitBounds);
        assert.deepEqual(await bounds(light), lightBounds);
        await page.getByRole('button',{name:'Reset view',exact:true}).click();
        await page.getByRole('button',{name:'Orbit left',exact:true}).click();
        await page.getByRole('button',{name:'Orbit right',exact:true}).click();
        await canvas.focus();await page.keyboard.press('ArrowUp');
        await page.getByRole('tab',{name:'Evidence',exact:true}).click();
        for(const disclosure of await page.locator('.wb-studio-evidence details').all()) await disclosure.locator('summary').click();
        for(const link of await page.locator('.wb-studio-evidence a').all()) {
          const href=await link.getAttribute('href');
          if(new URL(href,base).origin===base.origin) await download(href);
        }
        if(revision.downloads?.source) await download(new URL(revision.downloads.source,base),revision.downloads.source_sha256);
        const run=page.getByRole('button',{name:'Run validation',exact:true});
        if(await run.count()) {
          await run.click();await page.getByText('Fixture failed',{exact:true}).waitFor();
          await page.getByRole('button',{name:'Use corrected fixture'}).click();
          await page.getByText('Fixture passed',{exact:true}).waitFor();
        }
      } else await page.getByRole('heading',{name:'Legacy asset',exact:true}).waitFor();
      await download(await page.getByRole('link',{name:'Download asset descriptor',exact:true}).getAttribute('href'),row.content_sha256);
      await page.getByRole('button',{name:'Show revision history'}).click();
      const history=page.locator('.wb-revision-history');
      const assetRevisions=revisions.assets.filter(entry=>entry.id===row.id);
      for(const entry of assetRevisions) await history.getByRole('button',{name:'Inspect revision '+entry.revision,exact:true}).waitFor();
      const layout=await page.locator('.wb-assets-page').evaluate(node=>({width:node.clientWidth,scroll:node.scrollWidth,
        overflowing:[...node.querySelectorAll('*')].filter(child=>child.getBoundingClientRect().right>node.getBoundingClientRect().right+1)
          .slice(0,12).map(child=>({tag:child.tagName,class:child.className,text:child.textContent.slice(0,140),right:child.getBoundingClientRect().right}))}));
      item.layout=layout;
      assert.ok(layout.scroll<=layout.width+1,`${title} overflow at ${viewport.width}px: ${JSON.stringify(layout)}`);
      item.revisions=[];
      for(const entry of assetRevisions.filter(entry=>!entry.current)) {
        await history.getByRole('button',{name:'Inspect revision '+entry.revision,exact:true}).click();
        const historical=JSON.parse(await download(new URL('data/entities/'+entry.descriptor.file,base),entry.descriptor.sha256));
        if(historical.schema===2) {
          await page.locator('.wb-studio-canvas[data-lod="0"]').waitFor();
          await page.getByRole('tab',{name:'Evidence',exact:true}).click();
        } else await page.getByRole('heading',{name:'Legacy asset',exact:true}).waitFor();
        await download(await page.getByRole('link',{name:'Download asset descriptor',exact:true}).getAttribute('href'),entry.descriptor.sha256);
        item.revisions.push(entry.revision);
        await page.getByRole('button',{name:'Show revision history'}).click();
      }
      await page.getByRole('button',{name:'Back to assets',exact:true}).click();
      await search.clear();
    }
    assert.deepEqual(result.pageErrors,[]);
    assert.deepEqual(result.failedAssetRequests,[]);
    result.status='pass';
    await page.close();
    activePage=null;
    console.log(`PASS ${viewport.width}x${viewport.height}: all ${rows.length} assets, filters, subpages, LODs and downloads`);
  }
  receipt.downloads=[...checked].map(([url,value])=>({url,bytes:value.bytes.length,sha256:value.digest}));
  receipt.status='pass';
} catch(error) {
  receipt.status='fail';receipt.error=error.stack;process.exitCode=1;console.error(error);
  if(activePage && !activePage.isClosed()) {
    await mkdir(dirname(resolve(values.out)),{recursive:true});
    receipt.failurePage={url:activePage.url(),body:await activePage.locator('body').innerText().catch(()=>''),screenshot:resolve(values.out)+'.png'};
    await activePage.screenshot({path:receipt.failurePage.screenshot,fullPage:true}).catch(()=>{});
  }
} finally {
  await browser?.close();
  receipt.finishedAt=new Date().toISOString();
  await mkdir(dirname(resolve(values.out)),{recursive:true});
  await writeFile(values.out,JSON.stringify(receipt,null,2)+'\n');
}
