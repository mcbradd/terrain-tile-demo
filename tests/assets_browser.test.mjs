import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {test} from 'node:test';
import * as esbuild from 'esbuild';
import {chromium} from 'playwright';

const root = fileURLToPath(new URL('../', import.meta.url));
const legacy = JSON.stringify({schema:1,id:'ent_fixture_a'});
const digest = createHash('sha256').update(legacy).digest('hex');

async function fixture(t, {studio = false} = {}) {
  const descriptor = JSON.parse(await readFile(new URL('../assets/entities/ent_generator_portable_a/export/entity.json', import.meta.url)));
  const css=(await Promise.all(['theme.css','components/components.css','scene/workbench.css','assets/assets.css']
    .map(path=>readFile(new URL('../viewer/src/ui/'+path,import.meta.url),'utf8')))).join('\n');
  const bundle = await esbuild.build({bundle:true,write:false,format:'esm',platform:'browser',
    stdin:{resolveDir:root,contents:`
      import {createAssetsPage} from './viewer/src/ui/assets/browser.js';
      import {createAssetStudio} from './viewer/src/ui/assets/studio.js';
      const row = {id:'ent_fixture_a',name:'Fixture asset',version:1,entity_json:'fixture/entity.json',content_sha256:'${digest}',status:'Published'};
      window.attempts = {catalog:0,revisions:0};
      window.failCatalog = false; window.failRevisions = false;
      window.errors = [];
      addEventListener('unhandledrejection', e => window.errors.push(String(e.reason)));
      if (${studio}) {
        window.loads = [];
        const descriptor = ${JSON.stringify(descriptor)};
        const app = createAssetStudio({descriptor,descriptorUrl:new URL('/data/entities/generator/entity.json',location.href),
          row:{title:'Fixture asset',sourceRefs:[{file:'ent_generator_portable_a/ent_generator_portable_a_LOD0.glb',sha256:'a'.repeat(64)}]},inspectRenderer:() => ({spacing:.25,
            async load(bytes,lod) {window.loads.push(lod.n);return true;},
            async setLighting(value) {window.lighting=value;},setChannel(value) {window.channel=value;},setBackground(value) {window.background=value;},
            orient(value) {window.orbit=value;},setRotating(value) {return value;},setLightRotating(value) {return value;},reset() {},dispose() {},
            captureView() {return {camera:[1,2,3]};}})});
        const container=document.createElement('section');container.className='wb-assets-page';
        container.append(app.element);document.body.append(container);app.start();window.app=app;
      } else {
        const app = createAssetsPage({projectBase:new URL('/',location.href),
          loadCatalog:async () => {window.attempts.catalog++; if(window.failCatalog) throw Error('catalog offline');return [row];},
          loadRevisions:async () => {window.attempts.revisions++;if(window.failRevisions) throw Error('revisions offline');
            return [{...row,status:'active',tags:['field'],compatibility:{scene:true}}];}});
        document.body.append(app.element);window.app=app;
        window.activate=() => app.update({taskRoute:'assets'});
        window.deactivate=() => app.update({taskRoute:'scene'});
      }
    `}});
  let descriptorFailure = false;
  let lodFailure = false;
  const server = createServer(async (req,res) => {
    const path = new URL(req.url,'http://localhost').pathname;
    if(path==='/app.js') return res.writeHead(200,{'Content-Type':'text/javascript'}).end(bundle.outputFiles[0].contents);
    if(path==='/app.css') return res.writeHead(200,{'Content-Type':'text/css'}).end(css);
    if(path==='/data/entities/fixture/entity.json') return res.writeHead(descriptorFailure?503:200,{'Content-Type':'application/json'}).end(legacy);
    if(path.startsWith('/data/entities/generator/')) {
      if(lodFailure) return res.writeHead(503).end();
      const name=path.slice('/data/entities/generator/'.length);
      if(!descriptor.lods.some(lod=>lod.file===name)) return res.writeHead(404).end();
      const bytes=await readFile(new URL('../assets/entities/ent_generator_portable_a/export/'+name,import.meta.url));
      return res.writeHead(200,{'Content-Type':'model/gltf-binary'}).end(bytes);
    }
    res.writeHead(200,{'Content-Type':'text/html'}).end('<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/app.css"><script type="module" src="/app.js"></script><body class="wb-shell" style="display:block;height:auto">');
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>{server.closeAllConnections();server.close(resolve);}));
  const browser=await chromium.launch();
  t.after(()=>browser.close());
  const page=await browser.newPage();
  page.setDefaultTimeout(10000);
  const errors=[];
  page.on('pageerror',error=>errors.push(error.message));
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  await page.waitForFunction(()=>window.app);
  return {page,errors,setDescriptorFailure(value){descriptorFailure=value;},setLodFailure(value){lodFailure=value;}};
}

test('Assets retries failed catalog and descriptor downloads and restores search focus',async t=>{
  const {page,errors,setDescriptorFailure}=await fixture(t);
  await page.evaluate(()=>{window.failCatalog=true;window.activate();});
  await page.getByText('Catalog unavailable',{exact:true}).waitFor();
  await page.evaluate(()=>{window.failCatalog=false;});
  await page.getByRole('button',{name:'Retry catalog'}).click();
  const inspect=page.getByRole('button',{name:'Inspect Fixture asset'});
  await inspect.waitFor();
  setDescriptorFailure(true);
  await inspect.click();
  await page.getByText('Asset details unavailable',{exact:true}).waitFor();
  setDescriptorFailure(false);
  await page.getByRole('button',{name:'Retry asset download'}).click();
  await page.getByRole('heading',{name:'Legacy asset'}).waitFor();
  await page.getByRole('button',{name:'Back to assets'}).click();
  assert.equal(await page.evaluate(()=>document.activeElement?.textContent),'Inspect');
  await page.getByLabel('Search assets').fill('missing asset');
  await page.getByText('No matching assets',{exact:true}).waitFor();
  await page.getByLabel('Search assets').clear();
  await inspect.waitFor();
  assert.equal(await page.evaluate(()=>window.attempts.catalog),2);
  assert.deepEqual(errors,[]);
});

test('Assets inspection refreshes browsing filters from the loaded revision records',async t=>{
  const {page,errors}=await fixture(t);
  await page.evaluate(()=>window.activate());
  await page.getByRole('button',{name:'Inspect Fixture asset'}).click();
  await page.getByRole('heading',{name:'Legacy asset'}).waitFor();
  await page.getByRole('button',{name:'Back to assets'}).click();
  assert.deepEqual(await page.getByLabel('Lifecycle',{exact:true}).locator('option').allTextContents(),['All','active']);
  assert.deepEqual(await page.getByLabel('Compatibility',{exact:true}).locator('option').allTextContents(),['All','Scene-compatible']);
  assert.deepEqual(await page.getByLabel('Tag',{exact:true}).locator('option').allTextContents(),['All','field']);
  await page.getByLabel('Tag',{exact:true}).selectOption('field');
  await page.getByRole('button',{name:'Inspect Fixture asset'}).waitFor();
  assert.equal(await page.evaluate(()=>window.attempts.revisions),1);
  assert.deepEqual(errors,[]);
});

test('Assets revision filters recover after a failed request',async t=>{
  const {page,errors}=await fixture(t);
  await page.evaluate(()=>{window.failRevisions=true;window.activate();});
  await page.getByRole('button',{name:'Load revision filters'}).click();
  await page.getByText('Revision records unavailable',{exact:true}).waitFor();
  await page.evaluate(()=>{window.failRevisions=false;});
  await page.getByRole('button',{name:'Retry revisions'}).click();
  await page.getByText('Revision filters available',{exact:true}).waitFor();
  await page.getByLabel('Lifecycle',{exact:true}).selectOption('active');
  await page.getByRole('button',{name:'Inspect Fixture asset'}).waitFor();
  assert.deepEqual(errors,[]);
});

test('Asset subpages support keyboard navigation and LOD failure recovery without replacing the mounted mesh',async t=>{
  const {page,errors,setLodFailure}=await fixture(t,{studio:true});
  await page.getByText('Showing LOD 0',{exact:true}).waitFor();
  assert.equal(await page.getByLabel('Background',{exact:true}).inputValue(),'tabletop');
  assert.equal(await page.getByLabel('Lighting',{exact:true}).inputValue(),'daylight');
  assert.equal(await page.evaluate(()=>window.background),'tabletop');
  assert.equal(await page.evaluate(()=>window.lighting),'daylight');
  await page.getByRole('tab',{name:'Material',exact:true}).focus();
  await page.keyboard.press('ArrowRight');
  assert.equal(await page.getByRole('tab',{name:'Geometry',exact:true}).getAttribute('aria-selected'),'true');
  await page.getByRole('heading',{name:'Geometry',exact:true}).waitFor();
  await page.keyboard.press('End');
  await page.getByRole('heading',{name:'Attribution and downloads'}).waitFor();
  await page.keyboard.press('Home');
  await page.getByLabel('Diagnostic channel').selectOption('normal');
  assert.equal(await page.evaluate(()=>window.channel),'normal');
  await page.getByLabel('Background',{exact:true}).selectOption('tabletop');
  assert.equal(await page.evaluate(()=>window.background),'tabletop');
  const orbit = page.locator('.wb-studio-rotation').nth(0);
  const light = page.locator('.wb-studio-rotation').nth(1);
  for (const width of [1280, 320]) {
    await page.setViewportSize({width, height: 800});
    const bounds = control => control.evaluate(node => ({
      x: node.offsetLeft, y: node.offsetTop, width: node.offsetWidth, height: node.offsetHeight,
    }));
    const orbitBounds = await bounds(orbit);
    const lightBounds = await bounds(light);
    assert.equal(orbitBounds.width, lightBounds.width);
    assert.equal(orbitBounds.height, lightBounds.height);
    assert.equal(await orbit.textContent(), 'Pause rotation');
    assert.equal(await light.textContent(), 'Pause Light Rotation');
    assert.equal(await orbit.getAttribute('aria-pressed'), 'true');
    assert.equal(await light.getAttribute('aria-pressed'), 'true');
    await orbit.click();
    await light.click();
    assert.equal(await orbit.textContent(), 'Start rotation');
    assert.equal(await light.textContent(), 'Start Light Rotation');
    assert.deepEqual(await bounds(orbit), orbitBounds);
    assert.deepEqual(await bounds(light), lightBounds);
    await orbit.click();
    await light.click();
  }
  await page.getByRole('button',{name:'Reset view',exact:true}).click();
  assert.equal(await page.getByRole('button',{name:'Start rotation',exact:true}).getAttribute('aria-pressed'),'false');
  setLodFailure(true);
  await page.getByLabel('LOD',{exact:true}).selectOption('2');
  await page.getByText('LOD 2 unavailable',{exact:true}).waitFor();
  assert.deepEqual(await page.evaluate(()=>window.loads),[0]);
  assert.equal(await page.locator('canvas').getAttribute('data-lod'),'0');
  setLodFailure(false);
  await page.getByRole('button',{name:'Retry LOD'}).click();
  await page.getByText('Showing LOD 2',{exact:true}).waitFor();
  assert.deepEqual(await page.evaluate(()=>window.loads),[0,2]);
  assert.deepEqual(errors,[]);
});

test('Asset Evidence wraps long source references on narrow phones',async t=>{
  const {page,errors}=await fixture(t,{studio:true});
  await page.getByText('Showing LOD 0',{exact:true}).waitFor();
  await page.getByRole('tab',{name:'Evidence',exact:true}).click();
  for(const disclosure of await page.locator('.wb-studio-evidence details').all()) await disclosure.locator('summary').click();
  for(const width of [390,320]) {
    await page.setViewportSize({width,height:844});
    const layout=await page.locator('.wb-assets-page').evaluate(node=>({width:node.clientWidth,scroll:node.scrollWidth}));
    assert.ok(layout.scroll<=layout.width+1,`Evidence overflow at ${width}px: ${JSON.stringify(layout)}`);
  }
  assert.deepEqual(errors,[]);
});
