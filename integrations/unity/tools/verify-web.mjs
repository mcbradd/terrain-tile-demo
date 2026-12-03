// Early software-browser Web player smoke under the actual Pages base path.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, readdir, writeFile, mkdir } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, join, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright';
import { matchedViews } from './matched-views.mjs';

const { values } = parseArgs({ options: {
  directory: { type: 'string' }, receipt: { type: 'string' }, out: { type: 'string' },
  'viewer-base': { type: 'string' }, input: { type: 'string' }, 'expect-stripped-parity': { type: 'boolean' },
  prefix: { type: 'string' },
} });
const receipt = JSON.parse(await readFile(values.receipt, 'utf8'));
const directory = resolve(values.directory);
const out = resolve(values.out);
await mkdir(out, { recursive: true });
assert.equal(receipt.web_built, true);
const negative = values['expect-stripped-parity'] === true;
assert.equal(receipt.parity_variant_stripped, negative);
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const prefix = values.prefix ?? '/terrain-tile-demo/unity/';
assert.match(prefix, /^\/(?:[a-zA-Z0-9_-]+\/)+unity\/$/);
const projectPath = prefix.slice(0, -'unity/'.length);
let comparisonInput;
if (values['viewer-base']) {
  const staged = await readFile(values.input);
  assert.equal(digest(staged), receipt.input_manifest_sha256);
  comparisonInput = JSON.parse(staged);
}
const assets = new Map();
const fileLengths = new Map();
const types = { '.html': 'text/html', '.js': 'text/javascript', '.wasm': 'application/wasm',
  '.data': 'application/octet-stream', '.json': 'application/json', '.css': 'text/css', '.png': 'image/png' };
for (const entry of receipt.web_files) {
  assert.match(entry.path, /^[a-zA-Z0-9_.-]+(\/[a-zA-Z0-9_.-]+)*$/);
  assert(!entry.path.split('/').some(part => part === '.' || part === '..'));
  assert(!assets.has(entry.path));
  const path = join(directory, entry.path);
  const bytes = await readFile(path);
  assert.equal(bytes.length, entry.bytes, entry.path);
  assert.equal(digest(bytes), entry.sha256, entry.path);
  assets.set(entry.path, path);
  fileLengths.set(entry.path, entry.bytes);
}
const bytes = receipt.web_files.reduce((sum, entry) => sum + entry.bytes, 0);
const webInventorySha256 = digest(JSON.stringify(receipt.web_files.map(({ bytes, path, sha256 }) =>
  ({ bytes, path, sha256 }))));
assert.equal(bytes, receipt.web_download_bytes);
assert(bytes <= 64 * 1024 * 1024);
const observed = (await readdir(directory, { withFileTypes: true, recursive: true }))
  .filter(entry => !entry.isDirectory()).map(entry => {
    assert(entry.isFile());
    return relative(directory, join(entry.parentPath, entry.name)).replaceAll('\\', '/');
  });
assert.deepEqual(observed.sort(), [...assets.keys()].sort(), 'unlisted player files');
const server = createServer((req, res) => {
  const path = req.url.split('?')[0];
  if (path === projectPath || path === projectPath + 'report/') {
    res.writeHead(200, { 'Content-Type': 'text/html' }).end('<title>Candidate return target</title>');
    return;
  }
  const name = path === prefix ? 'index.html' : path.startsWith(prefix) ? path.slice(prefix.length) : '';
  const file = assets.get(name);
  if (!file) { res.writeHead(404).end(); return; }
  res.writeHead(200, {
    'Content-Type': types[extname(name)] ?? 'application/octet-stream',
    'Content-Length': fileLengths.get(name),
    'Cache-Control': 'no-store',
  });
  createReadStream(file).pipe(res);
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const base = 'http://127.0.0.1:' + server.address().port;
const browser = await chromium.launch({ headless: true, args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 760 }, deviceScaleFactor: 1 });
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Network.enable');
  await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });
  await cdp.send('Network.emulateNetworkConditions', {
    offline: false, latency: 100, downloadThroughput: 2_500_000, uploadThroughput: 2_500_000,
  });
  const requests = [];
  const errors = new Set();
  const mime = {};
  page.on('request', req => { if (/^https?:/.test(req.url())) requests.push(req); });
  page.on('pageerror', error => errors.add(error.message));
  page.on('console', message => {
    if (message.type() === 'error') errors.add(message.text());
  });
  page.on('response', response => {
    if (response.status() >= 400) errors.add(response.status() + ' ' + response.url());
    if (response.url().endsWith('.wasm')) mime.wasm = response.headers()['content-type'];
  });
  const query = '?aoi=anza_borrego_01&profile=workstation&item=generator&return=./';
  await page.goto(base + prefix + query);
  assert.equal(requests.length, 1, 'companion files loaded before opt-in');
  assert.equal(await page.locator('main').getAttribute('data-player-bytes'),
    String(bytes).padStart(8, '0'), 'displayed transfer size matches the hashed receipt');
  const started = performance.now();
  await page.locator('#start').click();
  await page.locator('html[data-unity-state=interactive][data-unity-aoi=anza_borrego_01]').waitFor({ timeout: 60000 });
  await page.waitForFunction(() => window.terrainCompanion);
  const canvas = page.locator('#unity');
  await canvas.screenshot({ path: join(out, 'anza-terrain.png') });
  const firstInteractiveMs = Math.round(performance.now() - started);
  const startupRequests = [...requests];
  assert(firstInteractiveMs <= 60000, 'full player must produce the first captured frame within 60 seconds');
  const parityNode = page.locator('html[data-unity-parity]');
  await parityNode.waitFor();
  const parity = JSON.parse(await parityNode.getAttribute('data-unity-parity'));
  assert.equal(parity.contract, 'portable-linear-swatches-v1');
  assert.equal(parity.variant, 'PARITY_SWATCH');
  assert.equal(parity.passed, !negative, JSON.stringify(parity));
  if (!negative) {
    assert.equal(parity.packedSamples, 4);
    assert.equal(parity.linearChannels, 64);
    assert.equal(parity.rgba.length, 80);
    assert(parity.maxLinearError <= 1 / 255);
  }
  await page.evaluate(() => window.terrainCompanion.SendMessage('TerrainCompanion', 'SelectMaterial', 'class'));
  await page.locator('html[data-unity-material=class]').waitFor();
  await canvas.screenshot({ path: join(out, 'anza-class.png') });
  await page.evaluate(() => window.terrainCompanion.SendMessage('TerrainCompanion', 'SelectAoi', 'st_helens_01'));
  await page.locator('html[data-unity-aoi=st_helens_01]').waitFor();
  await canvas.screenshot({ path: join(out, 'st-helens-class.png') });
  await page.evaluate(() => window.terrainCompanion.SendMessage('TerrainCompanion', 'SelectMaterial', 'terrain'));
  await page.locator('html[data-unity-material=terrain]').waitFor();
  await canvas.screenshot({ path: join(out, 'st-helens-terrain.png') });
  assert.equal(mime.wasm, 'application/wasm');
  const switchedRequests = [...requests];
  assert(switchedRequests.every(request => request.url().startsWith(base + prefix)));
  const names = switchedRequests.map(request => new URL(request.url()).pathname.slice(prefix.length) || 'index.html');
  assert.deepEqual(names.sort(), [...assets.keys()].sort(), 'each companion file is requested exactly once');
  const wireBytes = async entries => (await Promise.all(entries.map(request => request.sizes())))
    .reduce((sum, size) => sum + size.responseBodySize, 0);
  const startupEncodedBytes = await wireBytes(startupRequests);
  const postSwitchEncodedBytes = await wireBytes(switchedRequests.slice(startupRequests.length));
  assert.equal(startupEncodedBytes, bytes, 'local uncompressed server sends the exact five files');
  assert.equal(postSwitchEncodedBytes, 0, 'alternate AOI and both variants load from the same payload');
  const matched = comparisonInput && !negative ?
    await matchedViews(browser, page, values['viewer-base'], comparisonInput, out) : undefined;
  if (!negative) assert.deepEqual([...errors], []);
  const uniqueRequested = new Set(names);
  const uniqueRequestedBytes = receipt.web_files.reduce((sum, entry) =>
    sum + (uniqueRequested.has(entry.path) ? entry.bytes : 0), 0);
  await Promise.all([
    page.waitForURL(base + projectPath + '?aoi=anza_borrego_01&profile=workstation&item=generator'),
    page.locator('#back').click(),
  ]);
  const observation = {
    browser: browser.version(), kind: 'local software WebGL smoke', fullWebBytes: bytes, uniqueRequestedBytes,
    firstInteractiveMs,
    startupEncodedBytes, postSwitchEncodedBytes, totalEncodedBytes: startupEncodedBytes + postSwitchEncodedBytes,
    prefix, returnNavigationPassed: true,
    shaping: { downloadBitsPerSecond: 20_000_000, latencyMs: 100, cache: 'disabled' },
    aois: receipt.aois, materials: ['terrain', 'class'], wasmMime: mime.wasm,
    inputManifestSha256: receipt.input_manifest_sha256, webInventorySha256, checkedWebFiles: assets.size,
    parity, matched, negativeVariantFixture: negative,
    fixtureErrors: negative ? [...errors] : undefined,
  };
  await writeFile(join(out, 'web-smoke.json'), JSON.stringify(observation, null, 2) + '\n');
  console.log(JSON.stringify(observation));
} finally {
  await browser.close();
  server.close();
}
