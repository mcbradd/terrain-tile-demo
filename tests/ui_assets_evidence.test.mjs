import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdir, readFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {basename, resolve} from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const generator = 'ent_generator_portable_a';
const validationLimit = 500;
const scan = 'ent_scan_avocado_a';
const prefix = '/terrain-tile-demo/';

async function capture(page, name) {
  const directory = process.env.UI_ASSET_CAPTURE_DIR;
  if (!directory) return;
  await mkdir(directory, {recursive: true});
  await page.screenshot({path: resolve(directory, name), fullPage: true});
}

async function setup(t) {
  const playground = await import(process.env.UI_PLAYWRIGHT_MODULE ?? 'playwright');
  const esbuild = await import(process.env.UI_ESBUILD_MODULE ?? 'esbuild');
  const browser = await playground.chromium.launch({...(process.env.UI_BROWSER_CHANNEL ? {channel: process.env.UI_BROWSER_CHANNEL} : {}),
    args: ['--enable-unsafe-swiftshader']});
  t.after(() => browser.close());
  const assetNames = [[generator, 'Portable generator'], [scan, 'Avocado scan']];
  const descriptors = new Map();
  const rows = await Promise.all(assetNames.map(async ([id, name]) => {
    const bytes = await readFile(resolve(root, `assets/entities/${id}/export/entity.json`));
    const descriptor = JSON.parse(bytes);
    descriptors.set(id, descriptor);
    return {id, name, class: descriptor.class, version: descriptor.revision, entity_json: `${id}/entity.json`,
      content_sha256: sha256(bytes), thumbnail: `${id}/${descriptor.preview.file}`, usage_domain: descriptor.usage_domain,
      status: 'Published', lods: id === generator ? [{n:2,tris_max:validationLimit}] : undefined};
  }));
  const evidenceFixture = JSON.parse(await readFile(resolve(root, 'tests/fixtures/evidence/v1/contract.json')));
  const {record: observed, observation_id: observationId} = evidenceFixture.observations[0];
  const evidence = {schema: 1, aoi: observed.aoi, profile: observed.profile, contentId: observed.content_id,
    observations: [{label: 'Reference desktop frame interval', observationId, record: observed, applicability: 'current'},
      {label: 'Unrelated device', record: {...observed, aoi: 'beta'}, applicability: 'current'}],
    release: {viewed: {contentId: observed.content_id, releaseId: 'b'.repeat(64), sourceCommit: 'b'.repeat(40)},
      deployment: {releaseId: 'b'.repeat(64), state: 'pending', generation: 2},
      lastVerified: {contentId: observed.content_id, releaseId: 'a'.repeat(64), sourceCommit: 'a'.repeat(40),
        verifiedAt: '2026-12-01T00:00:00Z'}, nowMs: Date.parse('2026-12-03T00:00:00Z')},
    revisionHistory: [{label: 'Rejected revision fixture', detail: 'Synthetic workflow result', artifact: 'reports/alpha/index.html'}],
  };
  const bundled = await esbuild.build({write: false, bundle: true, format: 'esm', platform: 'browser',
    nodePaths: process.env.UI_NODE_MODULES ? [process.env.UI_NODE_MODULES] : [], stdin: {resolveDir: root, contents: `
      import {createAssetsPage} from './viewer/src/ui/assets/browser.js';
      import {createAssetStudio} from './viewer/src/ui/assets/studio.js';
      import {createEvidencePage} from './viewer/src/ui/evidence/page.js';
      import {createRouteCodec} from './viewer/src/ui/routes.js';
      import {mountWorkbench} from './viewer/src/ui/workbench.js';
      const base = new URL('/terrain-tile-demo/', location.origin);
      const root = document.getElementById('experiment');
      const rows = ${JSON.stringify(rows)};
      if (location.pathname.endsWith('/studio/')) {
        const descriptor = ${JSON.stringify(descriptors.get(generator))};
        const descriptorUrl = new URL('data/entities/${generator}/entity.json', base);
        const studio = createAssetStudio({descriptor, descriptorUrl, projectBase: base, row: rows[0]});
        root.append(studio.element); studio.start(); window.takeView = studio.captureView;
      } else {
        const routes = createRouteCodec({baseUrl:base,defaultAoi:'alpha',places:{alpha:{profiles:['desktop','mobile'],defaultProfile:'desktop'}}});
        const pending = new Map();
        let report;
        const publishSurface = (profile, activeSurfaceId, evidence) => pending.get(profile)({version:1,activeSurfaceId,evidence,
          coverage:'settled',items:rows.map(row=>({id:row.id,origin:'public'}))});
        const app = mountWorkbench(root,{canvas:document.createElement('canvas'),routes,places:[['alpha','Test place']],address:location.href,
          bridge:{loadContext(request,{publish}){
            pending.set(request.contentProfile,publish);
            if (request.contentProfile === 'desktop') publishSurface('desktop','${observed.measurement_scope.active_surface_id}');
          },observeEvidence(listener){report = listener;}},extraPages({selectItem}){
            const a=createAssetsPage({projectBase:base,selectItem,loadRevisions:async()=>[{
              id:'${generator}',title:'Portable generator',class:'generator',revision:rows[0].version,current:true,status:'active',
              descriptor:{file:'${generator}/entity.json',sha256:rows[0].content_sha256},
              lods:rows[0].lods,direct_uses:[{type:'scene',id:'anza_borrego_01'}]}]});
            const e=createEvidencePage({projectBase:base,loadEvidence:async()=>(${JSON.stringify(evidence)}),reportPath:()=> 'reports/alpha/index.html'});
            return {assets:a.element,evidence:e.element,update:state=>{a.update(state);e.update(state);}};
          }});
        window.sceneFixture = {app,pending,publishSurface,report};
      }
    `}});
  const css = ['viewer/src/ui/theme.css', 'viewer/src/ui/components/components.css', 'viewer/src/ui/scene/workbench.css',
    'viewer/src/ui/assets/assets.css', 'viewer/src/ui/evidence/evidence.css'];
  const stylesheet = (await Promise.all(css.map(path => readFile(resolve(root, path), 'utf8')))).join('\n');
  const types = {'.json': 'application/json', '.png': 'image/png', '.glb': 'model/gltf-binary', '.md': 'text/markdown'};
  const server = createServer(async (request, response) => {
    const path = new URL(request.url, 'http://localhost').pathname;
    if (path === `${prefix}fixture.mjs`) return response.writeHead(200, {'Content-Type': 'text/javascript'}).end(bundled.outputFiles[0].contents);
    if (path === `${prefix}fixture.css`) return response.writeHead(200, {'Content-Type': 'text/css'}).end(stylesheet);
    if (path === `${prefix}data/entities/library.json`) {
      return response.writeHead(200, {'Content-Type': 'application/json'}).end(JSON.stringify({entities: rows}));
    }
    const studio = /^\/terrain-tile-demo\/assets\/studio\/(daylight|softbox)\.hdr$/.exec(path);
    if (studio) {
      const bytes = await readFile(resolve(root, 'assets/studio', studio[1] + '.hdr'));
      return response.writeHead(200, {'Content-Type': 'application/octet-stream'}).end(bytes);
    }
    const match = /^\/terrain-tile-demo\/data\/entities\/([a-z_]+)\/([A-Za-z0-9_.-]+)$/.exec(path);
    if (match && descriptors.has(match[1])) {
      const name = match[2];
      const type = types[name.slice(name.lastIndexOf('.'))];
      if (type) {
        try {
          const bytes = await readFile(resolve(root, 'assets/entities', match[1], 'export', basename(name)));
          return response.writeHead(200, {'Content-Type': type}).end(bytes);
        } catch { /* Unknown fixture assets are unavailable. */ }
      }
    }
    if ([prefix, `${prefix}library/`, `${prefix}report/`, `${prefix}studio/`].includes(path)) {
      return response.writeHead(200, {'Content-Type': 'text/html'}).end(`<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1">
        <link rel="icon" href="data:,"><link rel="stylesheet" href="${prefix}fixture.css">
        <main class="wb-shell" id="experiment"></main><script type="module" src="${prefix}fixture.mjs"></script>`);
    }
    return response.writeHead(404).end();
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  return {browser, base: `http://127.0.0.1:${server.address().port}${prefix}`, descriptors};
}

test('own assets browse and actual portable rule exercise immutable fixture bytes', async t => {
  const {browser, base, descriptors} = await setup(t);
  const page = await browser.newPage({viewport: {width: 1440, height: 900}});
  const requests = [];
  const errors = [];
  page.on('request', request => requests.push(request.url()));
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(base);
  assert.equal(requests.some(url => url.endsWith('library.json')), false);
  await page.getByRole('button', {name: 'Assets', exact: true}).click();
  await page.getByRole('button', {name: 'Inspect Portable generator'}).waitFor();
  await page.getByLabel('Search assets').fill('no matching fixture');
  await page.getByText('No matching assets').waitFor();
  await page.getByLabel('Search assets').clear();
  await page.getByRole('button', {name: 'Inspect Portable generator'}).click();
  await page.locator('canvas[data-lod="0"]').waitFor();
  assert.equal(await page.getByRole('button', {name: 'Pause rotation'}).getAttribute('aria-pressed'), 'true');
  await page.getByRole('tab', {name: 'Evidence'}).click();
  await page.getByRole('button', {name: 'Run validation'}).click();
  const lod2 = descriptors.get(generator).lods.find(lod => lod.n === 2);
  const outcome = page.getByRole('status', {name: 'Portable validation result'});
  const timing = /Rule evaluation · \d+\.\d{2} ms \(download excluded\)/;
  await outcome.getByText(`ENTD-01 · LOD 2 mesh · ${validationLimit + 1} / ${validationLimit} triangles`,{exact:true}).waitFor();
  await outcome.getByText(timing).waitFor();
  const failed = await outcome.locator('[data-fixture-sha256]').getAttribute('data-fixture-sha256');
  assert.match(failed, /^[a-f0-9]{64}$/);
  assert.notEqual(failed, lod2.sha256);
  await capture(page, 'generator-validation.png');
  const transfers = requests.filter(url => url.endsWith(lod2.file)).length;
  await page.getByRole('button', {name: 'Use corrected fixture'}).click();
  await outcome.getByText(`ENTD-01 · LOD 2 mesh · ${lod2.tris} / ${validationLimit} triangles`,{exact:true}).waitFor();
  await outcome.getByText(timing).waitFor();
  await outcome.getByText(`Before ${validationLimit + 1} triangles · After ${lod2.tris} triangles`,{exact:true}).waitFor();
  assert.equal(await outcome.locator('[data-fixture-sha256]').getAttribute('data-fixture-sha256'), lod2.sha256);
  assert.equal(requests.filter(url => url.endsWith(lod2.file)).length, transfers);
  const download = await page.request.get(`${base}data/entities/${generator}/${lod2.file}`);
  assert.equal(sha256(await download.body()), lod2.sha256);
  await page.getByRole('button', {name: 'Show revision history'}).click();
  await page.getByText('Where used · scene: anza_borrego_01').waitFor();
  await page.getByRole('button', {name: 'Back to assets'}).click();
  await page.getByRole('button', {name: 'Inspect Avocado scan'}).click();
  await page.locator('canvas[data-lod="0"]').waitFor();
  await page.getByRole('tab', {name: 'Evidence'}).click();
  await page.getByText('Inspection only · processed third-party scan').waitFor();
  await page.getByRole('link', {name: 'Scan source'}).waitFor();
  // The pinned LOD0 POSITION bounds round to 0.118 × 0.091 × 0.091 m.
  await page.locator('.wb-studio-preview').getByText(
    'Width × height × depth 0.118 × 0.091 × 0.091 m · front +Z · up +Y', {exact: true}).waitFor();
  await capture(page, 'scan-attribution.png');
  assert.deepEqual(errors, []);
});

test('real turntable preserves camera and lighting when comparing LODs or diagnostic textures', async t => {
  const {browser, base} = await setup(t);
  const page = await browser.newPage({viewport: {width: 1280, height: 800}});
  const errors = [];
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
  await page.goto(`${base}studio/`);
  await page.locator('canvas[data-lod="0"]').waitFor();
  await page.locator('canvas[data-lighting="daylight"]').waitFor();
  await page.getByRole('button', {name: 'Reset view'}).click();
  const samples = await page.evaluate(async () => {
    const sample = () => new Promise(resolve => requestAnimationFrame(time => resolve({time, view: window.takeView()})));
    const first = await sample();
    await new Promise(resolve => setTimeout(resolve, 300));
    return [first, await sample()];
  });
  const [first, second] = samples;
  const turn = 2 * Math.PI;
  const angle = (second.view.lightRotation - first.view.lightRotation + turn) % turn;
  assert.ok(Math.abs(angle - (second.time - first.time) * turn / 60000) < .001);
  assert.deepEqual(second.view.camera, first.view.camera);
  await page.getByRole('button', {name: 'Pause Light Rotation'}).click();
  const original = await page.evaluate(() => window.takeView());
  assert.equal(original.spinning, false);
  await page.getByLabel('LOD').selectOption('2');
  await page.locator('canvas[data-lod="2"]').waitFor();
  assert.deepEqual(await page.evaluate(() => window.takeView()), original);
  const lit = await page.locator('canvas').screenshot();
  await page.getByLabel('Diagnostic channel').selectOption('normal');
  const normal = await page.locator('canvas').screenshot();
  assert.notEqual(sha256(normal), sha256(lit));
  assert.deepEqual(await page.evaluate(() => window.takeView()), original);
  await page.locator('canvas').focus();
  await page.keyboard.press('ArrowLeft');
  assert.notDeepEqual((await page.evaluate(() => window.takeView())).camera, original.camera);
  await page.getByRole('button', {name: 'Reset view'}).click();
  assert.deepEqual(await page.evaluate(() => window.takeView()), original);
  assert.deepEqual(errors, []);
});

test('evidence preserves project-base links and separates pending, verified and unavailable identities', async t => {
  const {browser, base} = await setup(t);
  const page = await browser.newPage({viewport: {width: 320, height: 568}, hasTouch: true});
  await page.goto(`${base}report/?aoi=alpha&profile=desktop&item=${generator}`);
  await page.getByText('Verification pending', {exact: true}).waitFor();
  await page.getByText('Last verified release', {exact: true}).waitFor();
  await page.getByText('Latest attempt unavailable', {exact: true}).waitFor();
  await page.getByText('No matching observation', {exact: true}).waitFor();
  await page.getByText('16.667 ms').waitFor();
  assert.equal(await page.getByRole('link', {name: 'Full report'}).getAttribute('href'),
    `${base}reports/alpha/index.html?aoi=alpha&profile=desktop&item=${generator}`);
  assert.equal(await page.getByRole('link', {name: 'Component gallery'}).getAttribute('href'), `${base}gallery/`);
  await page.getByText('Read-only workflow evidence', {exact: true}).waitFor();
  assert.equal(await page.locator('.wb-evidence-page').evaluate(node => node.scrollWidth <= node.clientWidth), true);
  await capture(page, 'evidence-phone.png');
});

test('scene evidence only rewrites changed readouts and rejects uncommitted or superseded surface receipts', async t => {
  const {browser, base} = await setup(t);
  const page = await browser.newPage();
  await page.goto(`${base}report/`);
  await page.waitForFunction(() => window.sceneFixture?.app.getState().renderedContext?.coverage === 'settled');
  const observations = await page.evaluate(async () => {
    const {app,pending,publishSurface,report} = window.sceneFixture;
    const first = app.getState().renderedContext.activeSurfaceId;
    const second = '9'.repeat(64);
    const fact = (label,detail) => ({tone:'neutral',label,detail});
    const initial = {activeSurfaceId:first,quality:fact('Quality · 2.00 px','40.00 m'),
      resources:fact('10 triangles','4 draws'),device:fact('Device timing unmeasured')};
    report(initial);
    const selectors = ['.wb-status-cluster button > .wb-status','.wb-status-resources > .wb-status',
      '.wb-status-secondary > .wb-status','.wb-evidence-current > .wb-status:nth-of-type(1)',
      '.wb-evidence-current > .wb-status:nth-of-type(2)','.wb-evidence-current > .wb-status:nth-of-type(3)'];
    const names = ['footer quality','footer resources','footer device','Evidence quality','Evidence resources','Evidence device'];
    const hash = document.querySelector('.wb-evidence-current details');
    hash.open = true;
    function capture(action) {
      const before = selectors.map(selector => document.querySelector(selector));
      const watchers = before.map(node => {
        const watcher = new MutationObserver(() => {});
        watcher.observe(node,{childList:true,attributes:true,subtree:true,characterData:true});
        return watcher;
      });
      action();
      return names.filter((_,i) => {
        const changed = before[i] !== document.querySelector(selectors[i]) || watchers[i].takeRecords().length > 0;
        watchers[i].disconnect();
        return changed;
      });
    }
    const resources = {...initial,resources:fact('20 triangles','9 draws')};
    const resourceChanges = capture(() => report(structuredClone(resources)));
    const quality = {...resources,quality:fact('Quality · 2.01 px','39.99 m')};
    const qualityChanges = capture(() => report(structuredClone(quality)));
    const identical = capture(() => report(structuredClone(quality)));
    const keepsHash = document.querySelector('.wb-evidence-current details') === hash && hash.open;
    app.dispatch({type:'content/request',aoi:'alpha',contentProfile:'mobile'});
    await Promise.resolve();
    if (!pending.has('mobile')) throw new Error('Fixture did not start its second generation');
    const next = {...quality,activeSurfaceId:second,quality:fact('Quality · 3.00 px','25.00 m')};
    const premature = capture(() => report(next));
    // Commit the new surface while an earlier renderer publication would still be throttled.
    const committed = capture(() => publishSurface('mobile',second,next));
    const stale = capture(() => report(initial));
    return {resourceChanges,qualityChanges,identical,keepsHash,premature,committed,stale,
      currentSurface:app.getState().renderedContext.activeSurfaceId,
      currentQuality: document.querySelector(selectors[0]).textContent};
  });
  assert.deepEqual(observations,{resourceChanges:['footer resources','Evidence resources'],
    qualityChanges:['footer quality','Evidence quality'],identical:[],keepsHash:true,premature:[],
    committed:['footer quality','Evidence quality'],stale:[],currentSurface:'9'.repeat(64),currentQuality:'•Quality · 3.00 px25.00 m'});
});
