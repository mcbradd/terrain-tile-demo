// Browser fixtures use the production template and exercise HTTP cancellation separately from Unity.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { chromium } from 'playwright';

const project = '/terrain-tile-demo/releases/candidate/';
const unity = project + 'unity/';
const assets = {
  'web.loader.js': {
    mime: 'text/javascript',
    body: `
      window.createUnityInstance = function (canvas, config) {
        const fixtureId = ++window.creates;
        if (![config.dataUrl, config.codeUrl, config.frameworkUrl].every(url => url.startsWith('blob:')))
          throw new Error('Unmanaged runtime download');
        let revision = 0;
        let started = false;
        const present = aoi => {
          canvas.terrainFrameRevision = ++revision;
          canvas.dispatchEvent(new CustomEvent('terrain-companion-frame', {detail:{revision,aoi,
            material:'terrain',grid:'0'.repeat(64),view:'workbench',camera:'{}'}}));
        };
        const held = window.fixture === 'held-frame';
        const bootstrap = () => { started = true; present('anza_borrego_01'); };
        const instance = {fixtureId,canvas,SendMessage(_actor,method,aoi) {
          if (method !== 'SelectAoi') return;
          window.requestedAois.push(aoi);
          if (started && !held) present(aoi);
        },Quit() {window.quits.push(fixtureId);}};
        if (window.fixture === 'unsupported') {
          config.showBanner('WebGL 2 unavailable', 'error');
          return Promise.reject(new Error('Unsupported WebGL'));
        }
        if (window.fixture === 'late') return new Promise(resolve => {
          window.finishOld = () => { bootstrap(); resolve(instance); };
        });
        if (held) window.presentFixtureFrame = present;
        else if (window.fixture === 'delayed-start') window.startFixtureScene = bootstrap;
        else bootstrap();
        return Promise.resolve(instance);
      };
    `,
  },
  'web.framework.js': { mime: 'text/javascript', body: '/* framework stub */' },
  'web.data': { mime: 'application/octet-stream', body: '0'.repeat(128) },
  'web.wasm': { mime: 'application/wasm', body: '0'.repeat(16) },
};
const runtimeBytes = Object.values(assets).reduce((sum, { body }) => sum + Buffer.byteLength(body), 0);
const source = await readFile(new URL('../Assets/WebGLTemplates/TerrainCompanion/index.html', import.meta.url), 'utf8');
const fields = {
  LOADER_FILENAME: 'web.loader.js', DATA_FILENAME: 'web.data', FRAMEWORK_FILENAME: 'web.framework.js',
  CODE_FILENAME: 'web.wasm', WIDTH: 640, HEIGHT: 480, COMPANY_NAME: 'Fixture', PRODUCT_NAME: 'Fixture',
  PRODUCT_VERSION: '1',
};
const html = source.replace(/{{{ ([A-Z_]+) }}}/g, (_, field) => {
  assert(field in fields, field);
  return fields[field];
}).replace('data-runtime-bytes="00000000"', `data-runtime-bytes="${String(runtimeBytes).padStart(8, '0')}"`);

let mode = 'healthy';
let runtimeRequests = 0;
let serverAborted = 0;
const server = createServer((req, res) => {
  const path = new URL(req.url, 'http://localhost').pathname;
  if (path === unity || path === unity + 'index.html') return res.writeHead(200, { 'Content-Type': 'text/html' }).end(html);
  if ([project, project + 'report/', project + 'walkthrough/', project + 'report/st_helens_01.html'].includes(path))
    return res.writeHead(200, { 'Content-Type': 'text/html' }).end('<title>Test destination</title>');
  if (!path.startsWith(unity + 'Build/')) return res.writeHead(404).end();
  runtimeRequests++;
  const name = path.slice((unity + 'Build/').length);
  const asset = assets[name];
  if (!asset || mode === 'missing' && name === 'web.data') return res.writeHead(404).end();
  if (name === 'web.data' && ['slow', 'stalled'].includes(mode)) {
    res.writeHead(200, { 'Content-Type': asset.mime });
    res.once('close', () => { if (!res.writableFinished) serverAborted++; });
    if (mode === 'slow') res.write(asset.body.slice(0, 16));
    else res.flushHeaders();
    return;
  }
  const mime = mode === 'wrong-mime' && name === 'web.wasm' ? 'text/html' : asset.mime;
  let body = asset.body;
  if (mode === 'truncated' && name === 'web.data') body = body.slice(0, 40);
  if (mode === 'missing-constructor' && name === 'web.loader.js') body = ' '.repeat(body.length);
  return res.writeHead(200, { 'Content-Type': mime }).end(body);
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const host = 'http://127.0.0.1:' + server.address().port;
const browser = await chromium.launch({ headless: true });
const cases = [];
try {
  const page = await browser.newPage();
  page.setDefaultTimeout(6_000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(() => {
    window.creates = 0;
    window.requestedAois = [];
    window.quits = [];
  });
  const enter = async (query = '', path = unity) => page.goto(host + path + query);
  const state = name => page.locator(`html[data-unity-state="${name}"]`).waitFor();
  const button = id => page.locator('#' + id);
  const context = 'aoi=st_helens_01&profile=workstation&item=generator';
  await enter('?' + context);
  assert.equal(runtimeRequests, 0);
  assert.equal(await button('back').getAttribute('href'), host + project + 'report/?' + context);
  const recording = new URL(await button('recording').getAttribute('href'));
  assert.equal(recording.pathname, project + 'walkthrough/');
  assert.equal(recording.searchParams.get('aoi'), 'st_helens_01');
  assert.equal(recording.searchParams.get('profile'), 'workstation');
  assert.equal(recording.searchParams.get('item'), 'generator');
  assert.equal(recording.searchParams.get('return'), project + 'report/?' + context);
  for (const unsafe of ['https://example.com/', '//example.com/', '/terrain-tile-demo/report/', '../report/', 'walkthrough/']) {
    await enter('?' + context + '&' + new URLSearchParams({ return: unsafe }));
    assert.equal(await button('back').getAttribute('href'), host + project + 'report/?' + context);
  }
  await enter('?' + context + '&' + new URLSearchParams({ return: 'report/st_helens_01.html?notice=stale#quality' }), unity + 'index.html');
  assert.equal(await button('back').getAttribute('href'), host + project + 'report/st_helens_01.html?notice=stale&' + context + '#quality');
  await button('back').click();
  assert.equal(new URL(page.url()).hash, '#quality');
  cases.push('no speculative player files; same-snapshot viewer, report and recording routes; foreign/base escape rejected');

  await enter();
  mode = 'slow';
  await button('start').click();
  await page.waitForFunction(() => document.querySelector('#progress').value > 0);
  assert(await button('progress').isVisible());
  await button('cancel').click();
  await state('cancelled');
  await page.waitForFunction(() => document.activeElement?.id === 'start');
  await assert.doesNotReject(async () => {
    const timeout = Date.now() + 2_000;
    while (!serverAborted && Date.now() < timeout) await new Promise(resolve => setTimeout(resolve, 25));
    assert(serverAborted > 0, 'server must observe aborted managed transfer');
  });
  assert.equal(await page.evaluate(() => window.creates), 0);
  cases.push('progress follows partial bodies and cancel closes the active HTTP response');

  for (const failed of ['missing', 'wrong-mime', 'truncated']) {
    mode = failed;
    await button('start').click();
    await state('error');
    assert(await button('recording').isVisible());
    assert.equal(await page.evaluate(() => window.creates), 0);
  }
  mode = 'healthy';
  await page.evaluate(() => { window.fixture = 'unsupported'; });
  await button('start').click();
  await state('error');
  assert(await button('recording').isVisible());
  assert.equal(await page.evaluate(() => window.creates), 1);
  cases.push('missing or truncated data, wrong MIME and unsupported WebGL retain recovery');

  await page.clock.install();
  mode = 'stalled';
  const requested = page.waitForResponse(response => response.url().endsWith('web.data'));
  await button('start').click();
  await requested;
  await page.clock.runFor(70_001);
  await state('error');
  assert.match(await button('status').textContent(), /too long/);
  cases.push('no progress reaches the bounded timeout');

  mode = 'healthy';
  await page.evaluate(() => { window.fixture = 'late'; });
  await button('start').click();
  await page.waitForFunction(() => window.finishOld);
  await button('cancel').click();
  await state('cancelled');
  await page.evaluate(() => { window.fixture = 'healthy'; });
  await button('start').click();
  await page.waitForFunction(() => window.terrainCompanion?.fixtureId === 3);
  await page.evaluate(() => window.finishOld());
  await page.waitForFunction(() => window.quits.length > 0);
  assert.deepEqual(await page.evaluate(() => window.quits), [2]);
  assert.equal(await page.evaluate(() => window.terrainCompanion?.fixtureId), 3);
  await button('cancel').click();
  await state('closed');
  assert.deepEqual(await page.evaluate(() => window.quits), [2, 3]);
  assert.equal(await page.locator('canvas').count(), 0);
  mode = 'missing-constructor';
  await button('start').click();
  await state('error');
  assert.equal(await page.evaluate(() => window.creates), 3);
  mode = 'healthy';
  cases.push('late instance quits once, newer retry stays interactive and closes once');

  for (let index = 0; index < 3; index++) {
    const pageQuery = '?' + context + '&' + new URLSearchParams({ return: './#selection' });
    await enter(pageQuery);
    await button('start').click();
    await page.waitForFunction(() => window.terrainCompanion);
    await button('back').click();
    assert.equal(page.url(), host + project + '?' + context + '#selection');
  }
  await enter('?aoi=st_helens_01');
  await page.evaluate(() => { window.fixture = 'held-frame'; });
  await button('start').click();
  await page.waitForFunction(() => window.terrainCompanion && window.presentFixtureFrame);
  assert.equal(await button('cancel').textContent(), 'Cancel');
  await page.evaluate(() => {
    window.presentFixtureFrame('anza_borrego_01');
    window.presentFixtureFrame('anza_borrego_01');
  });
  await state('loading');
  assert.deepEqual(await page.evaluate(() => window.requestedAois), ['st_helens_01']);
  await page.evaluate(() => window.presentFixtureFrame('st_helens_01'));
  await state('interactive');
  assert.equal(await page.locator('html').getAttribute('data-unity-aoi'), 'st_helens_01');
  assert.equal(await page.locator('html').getAttribute('data-unity-frame'), '3');
  assert.equal(await button('cancel').textContent(), 'Close Unity');
  cases.push('loader completion and a presented different AOI cannot announce readiness');
  await enter('?aoi=st_helens_01');
  await page.evaluate(() => { window.fixture = 'held-frame'; });
  await button('start').click();
  await page.waitForFunction(() => window.terrainCompanion && window.presentFixtureFrame);
  await button('cancel').click();
  await page.evaluate(() => window.presentFixtureFrame('st_helens_01'));
  await state('cancelled');
  assert.equal(await page.locator('canvas').count(), 0);
  cases.push('cancelling a loaded but unpresented frame ignores the detached late presentation');
  await enter('?aoi=st_helens_01');
  await page.evaluate(() => { window.fixture = 'delayed-start'; });
  await button('start').click();
  await page.waitForFunction(() => window.terrainCompanion && window.startFixtureScene);
  assert.deepEqual(await page.evaluate(() => window.requestedAois), []);
  await state('loading');
  await page.evaluate(() => window.startFixtureScene());
  await state('interactive');
  assert.deepEqual(await page.evaluate(() => window.requestedAois), ['st_helens_01']);
  assert.equal(await page.locator('html').getAttribute('data-unity-aoi'), 'st_helens_01');
  cases.push('the selected initial AOI is requested once after the delayed player bootstrap');
  assert.deepEqual(errors, []);
  cases.push('three linked returns preserve AOI, profile, item and anchor');
  console.log(JSON.stringify({ cases, serverAborted }));
} finally {
  await browser.close();
  server.close();
}
