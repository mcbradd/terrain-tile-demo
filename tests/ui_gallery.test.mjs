import assert from 'node:assert/strict';
import {mkdir, readFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {extname, relative, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {test} from 'node:test';
import {PROFILES} from '../tools/capture/performance/workloads.mjs';

const source = fileURLToPath(new URL('../viewer/src/', import.meta.url));
const mime = {'.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css'};

async function browserFixture(t) {
  const playwright = await import(process.env.UI_PLAYWRIGHT_MODULE ?? 'playwright');
  const browser = await playwright.chromium.launch(process.env.UI_BROWSER_CHANNEL
    ? {channel: process.env.UI_BROWSER_CHANNEL} : {});
  t.after(() => browser.close());
  const server = createServer(async (request, response) => {
    const pathname = new URL(request.url, 'http://localhost').pathname;
    if (pathname === '/workbench-test.html') {
      response.writeHead(200, {'Content-Type': 'text/html'}).end(`<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1">
        <link rel="stylesheet" href="/ui/theme.css"><link rel="stylesheet" href="/ui/components/components.css">
        <link rel="stylesheet" href="/ui/scene/workbench.css"><main id="test-workbench"></main>`);
      return;
    }
    const path = resolve(source, `.${pathname}`);
    if (relative(source, path).startsWith('..') || !Object.hasOwn(mime, extname(path))) {
      response.writeHead(404).end();
      return;
    }
    try {
      const bytes = await readFile(path);
      response.writeHead(200, {'Content-Type': mime[extname(path)]}).end(bytes);
    }
    catch { response.writeHead(404).end(); }
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  return {browser, url: `http://127.0.0.1:${server.address().port}/ui/gallery.html`};
}

async function openGallery(browser, url, options = {}) {
  const page = await browser.newPage(options);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(url);
  await page.locator('.wb-context').waitFor();
  return {page, errors};
}

test('gallery applies the responsive workbench rules and keeps detail recovery reachable', async t => {
  const {browser, url} = await browserFixture(t);
  const {page, errors} = await openGallery(browser, url, {viewport: {width: 1440, height: 900}});
  const shell = page.locator('#component-gallery');
  const canvas = page.locator('canvas');
  const layers = page.locator('[data-feature-toggle]');
  const panel = page.getByRole('complementary', {name: 'Features', exact: true});
  await page.getByRole('button',{name:'Quality warning'}).waitFor();
  for (const [width, height, type] of [[1440, 900, 'wide'], [2048, 993, 'wide'], [1280, 720, 'wide'],
    [1024, 768, 'medium'], [768, 1024, 'medium'], [390, 844, 'phone'], [320, 568, 'phone'], [844, 390, 'medium']]) {
    await page.setViewportSize({width, height});
    await page.waitForFunction(({type,height}) => {
      const shell = document.getElementById('component-gallery');
      return shell.dataset.layout === type && shell.style.getPropertyValue('--wb-viewport-height') === height+'px';
    },{type,height});
    await canvas.waitFor();
    const rect = await canvas.boundingBox();
    if (type === 'wide') assert.ok(rect.width >= width * .65);
    if (type === 'phone' && rect.height < height * .50) {
      const details = await shell.evaluate(node => Object.fromEntries([
        '.wb-context', '.wb-workspace', '.wb-scene-title', '.wb-scene-controls', '.wb-status-bar', '.wb-nav',
      ].map(selector => [selector, node.querySelector(selector).getBoundingClientRect().height])));
      assert.fail(`${width}×${height}: terrain height ${rect.height}; ${JSON.stringify(details)}`);
    }
    if (type === 'medium') {
      const workspace = await page.locator('.wb-workspace').boundingBox();
      assert.ok(rect.width * rect.height >= workspace.width * workspace.height * .60,
        width + ' x ' + height + ': canvas ' + JSON.stringify(rect) + ' in ' + JSON.stringify(workspace));
    }
    assert.equal(await shell.evaluate(node => node.scrollWidth <= node.clientWidth), true);
  }
  assert.equal(await shell.getAttribute('data-detail'), 'focused');
  await panel.waitFor({state:'hidden'});
  assert.equal(await panel.isVisible(), false);
  await page.locator('.wb-help > summary').click();
  await layers.click();
  assert.equal(await canvas.isVisible(), true);
  assert.equal(await page.locator('.wb-scene').evaluate(e=>e.inert), true);
  assert.equal(await page.evaluate(() => document.activeElement.textContent), 'Back');
  await page.keyboard.press('Escape');
  await canvas.waitFor();
  assert.equal(await page.evaluate(() => document.activeElement.textContent), 'Help');

  const phone = {width: 390, height: 844};
  await page.setViewportSize(phone);
  await page.waitForFunction(height => {
    const root = document.getElementById('component-gallery');
    return root.dataset.layout === 'phone' && root.dataset.detail === 'sheet' &&
      root.style.getPropertyValue('--wb-viewport-height') === height + 'px';
  }, phone.height);
  await layers.click();
  const sheet = await panel.boundingBox();
  assert.ok(sheet.height <= Math.floor(phone.height * .45), 'Phone sheet height ' + sheet.height);
  assert.equal(await layers.isVisible(), true);
  await page.getByRole('button', {name: 'Hide features', exact: true}).click();
  assert.equal(await page.evaluate(() => document.activeElement.textContent), 'Show features');
  assert.deepEqual(errors, []);
  await page.close();
});

test('gallery demonstrates real keyboard controls, independent axes, fixture recovery and semantic contrast', async t => {
  const {browser, url} = await browserFixture(t);
  const {page, errors} = await openGallery(browser, url, {viewport: {width: 1440, height: 900}, hasTouch: true});
  const baseMaps = page.getByRole('group', {name: 'Base map'});
  const terrain = baseMaps.getByRole('radio', {name: 'Terrain'});
  await terrain.focus();
  await page.keyboard.press('ArrowRight');
  assert.equal(await baseMaps.getByRole('radio', {name: 'Slope'}).isChecked(), true);
  await page.getByRole('checkbox', {name: 'Streams'}).check();
  const profileOptions = await page.getByLabel('Content budget').locator('option').evaluateAll(options =>
    options.map(option => option.value).sort());
  assert.deepEqual(profileOptions, [...PROFILES].sort());
  await page.getByLabel('Display preview').selectOption('optical-additive');
  await page.getByLabel('Content budget').selectOption('mobile_ar');
  assert.equal(await page.getByLabel('Display preview').inputValue(), 'optical-additive');
  assert.equal(await baseMaps.getByRole('radio', {name: 'Slope'}).isChecked(), true);
  assert.equal(await page.getByRole('checkbox', {name: 'Streams'}).isChecked(), true);
  assert.ok((await page.getByRole('button', {name: 'Fit'}).boundingBox()).height >= 44);
  await page.getByLabel('Place').selectOption('st_helens_01');
  await page.getByText('Loading Mount St. Helens').waitFor();
  await page.getByRole('heading', {name: 'Mount St. Helens'}).waitFor();

  for (const theme of ['dark', 'light']) {
    await page.getByLabel('Theme').selectOption(theme);
    const contrast = await page.evaluate(() => {
      const style = getComputedStyle(document.documentElement);
      const px = key => style.getPropertyValue(`--wb-${key}`).trim();
      const luminance = color => {
        const rgb = color.slice(1).match(/../g).map(x => parseInt(x, 16) / 255)
          .map(x => x <= .04045 ? x / 12.92 : ((x + .055) / 1.055) ** 2.4);
        return .2126 * rgb[0] + .7152 * rgb[1] + .0722 * rgb[2];
      };
      const ratio = (a, b) => {
        const values = [luminance(px(a)), luminance(px(b))].sort((a, b) => b - a);
        return (values[0] + .05) / (values[1] + .05);
      };
      const backings = ['canvas', 'surface', 'raised'];
      return {
        text: Math.min(...backings.flatMap(bg => ['text', 'muted', 'warning', 'failure', 'success', 'accent']
          .map(role => ratio(role, bg))), ratio('accent', 'accent-ink')),
        controls: Math.min(...backings.flatMap(bg => ['control-border', 'accent'].map(role => ratio(role, bg)))),
      };
    });
    assert.ok(contrast.text >= 4.5, `${theme} text: ${contrast.text}`);
    assert.ok(contrast.controls >= 3, `${theme} controls: ${contrast.controls}`);
  }

  await page.getByRole('button', {name: 'Assets', exact: true}).click();
  await page.getByRole('button', {name: 'Inspect generator'}).click();
  await page.getByText('Show full digest').click();
  await page.getByText('2d119ed9e0e4ab583a3053afa47dd012ee5634fcb39d8abba86d805806942ee3').waitFor();
  await page.getByRole('button', {name: 'Evidence', exact: true}).click();
  await page.getByText('Track stale').waitFor();
  assert.equal(await page.getByRole('button', {name: 'Export observation'}).isDisabled(), true);
  await page.getByRole('button', {name: 'Show failure'}).click();
  await page.getByText('Validation failed').waitFor();
  await page.getByRole('button', {name: 'Show recovery'}).click();
  await page.getByText('Corrected fixture state').waitFor();
  assert.equal(await page.evaluate(() => document.activeElement.textContent), 'Show failure');
  await page.getByRole('button', {name: 'Scene', exact: true}).click();
  await page.setViewportSize({width: 320, height: 568});
  await page.waitForFunction(() => document.getElementById('component-gallery').dataset.layout === 'phone');
  const compactBox = await page.locator('canvas').boundingBox();
  assert.ok(compactBox.height >= 568 * .50, JSON.stringify(compactBox));
  const layers = page.locator('[data-feature-toggle]');
  assert.ok((await layers.boundingBox()).height >= 44);
  await layers.click();
  await page.getByRole('group', {name: 'View', exact: true}).getByRole('radio', {name: 'Top'}).check();
  assert.deepEqual(errors, []);
  await page.close();
});

test('map controls retain preferences and report current source, empty classes and fallback accessibly', async t => {
  const {browser, url} = await browserFixture(t);
  const page = await browser.newPage({viewport:{width:1440,height:900},hasTouch:true});
  const attack = '<img src="/bad" onerror="window.sourceInjected=true">';
  await page.goto(new URL('/workbench-test.html', url).href);
  const mountMapFixture = async ({attack, legacy}) => {
    const {createRouteCodec} = await import('/ui/routes.js');
    const {MAP_PREFERENCES_KEY} = await import('/ui/state.js');
    const {mountWorkbench} = await import('/ui/workbench.js');
    if (legacy) localStorage.setItem(MAP_PREFERENCES_KEY, JSON.stringify({baseMap:'slope'}));
    const profiles = ['integrated_laptop','mobile_ar'];
    const places = [['area_a','Area A'],['area_b','Area B']];
    const routes = createRouteCodec({baseUrl:location.origin+'/',defaultAoi:'area_a',
      places:Object.fromEntries(places.map(([id]) => [id,{profiles,defaultProfile:'integrated_laptop'}]))});
    let observer;
    const bridge = {
      loadContext(request,{publish}) {
        publish({version:1,coverage:'settled',items:[],activeSurfaceId:`fixture-${request.generation}`});
      },
      updateScene({baseMap,overlays,renderedContext}) {
        if (!renderedContext) return;
        observer({...renderedContext,imagery:{status:baseMap === 'imagery' ? 'loading' : 'off'},
          travel:{status:overlays.travel ? 'loading' : 'off'}});
      },
      observeMapContext(listener) { observer = listener; },
    };
    const workbench = mountWorkbench(document.querySelector('#test-workbench'),
      {canvas:document.createElement('canvas'),routes,places,bridge});
    window.mapFixture = {
      publish(status, {generation,aoi} = workbench.getState().contextRequest) {
        observer({generation,aoi,imagery:{status,resolution_m:10,source:{attribution:aoi === 'area_a' ? attack : 'Area B source',
          acquisition_type:'aerial',acquisition_year:aoi === 'area_a' ? 2024 : 2023,native_resolution_m:0.6}},
        travel:{status,counts:{road:10,rail:0,trail:3},source:{attribution:'USGS fixture travel credit'}}});
      },
      workbench,
    };
  };
  await page.evaluate(mountMapFixture,{attack,legacy:true});
  const base = page.getByRole('group',{name:'Base map'});
  const terrain = base.getByRole('radio',{name:'Terrain',exact:true});
  const slope = base.getByRole('radio',{name:'Slope',exact:true});
  const imagery = base.getByRole('radio',{name:'Satellite / aerial',exact:true});
  const travel = page.getByRole('checkbox',{name:'Travel routes',exact:true});
  const imageryStatus = page.locator('#workbench-imagery-status');
  const travelStatus = page.locator('#workbench-travel-status');
  assert.equal(await slope.isChecked(),true);
  assert.equal(await travel.isChecked(),false);
  await slope.press('ArrowRight');
  await page.keyboard.press('ArrowRight');
  assert.equal(await imagery.isChecked(),true);
  await imageryStatus.getByText('Loading imagery.',{exact:false}).waitFor();
  await travel.press('Space');
  assert.equal(await travel.isChecked(),true);
  await travelStatus.getByText('Loading travel routes…',{exact:true}).waitFor();
  await page.evaluate(() => mapFixture.publish('error'));
  await imageryStatus.getByText('Showing Terrain.',{exact:false}).waitFor();
  await travelStatus.getByText('Travel routes could not load.',{exact:false}).waitFor();
  await imagery.press('ArrowRight');
  assert.equal(await terrain.isChecked(),true);
  await terrain.press('ArrowLeft');
  await travel.press('Space');
  await travel.press('Space');
  await page.evaluate(() => mapFixture.publish('ready'));
  await imageryStatus.getByText('Aerial photography · Acquired 2024',{exact:true}).waitFor();
  await page.getByText('Native 0.6 m/px · Display texture 10 m/px',{exact:true}).waitFor();
  await page.getByText(attack,{exact:true}).waitFor();
  assert.equal(await page.locator('img[src="/bad"]').count(),0);
  await travelStatus.getByText('No rail features in the source for this area.',{exact:true}).waitFor();
  await page.getByRole('list',{name:'Travel legend'}).waitFor();
  await mkdir('build/map-controls-inspection',{recursive:true});
  await page.screenshot({path:'build/map-controls-inspection/desktop.png'});

  await page.getByLabel('Place').selectOption('area_b');
  await page.evaluate(() => {
    mapFixture.publish('ready');
    mapFixture.publish('error',{generation:1,aoi:'area_a'});
  });
  await imageryStatus.getByText('Aerial photography · Acquired 2023',{exact:true}).waitFor();
  await page.getByText('Area B source',{exact:true}).waitFor();
  assert.equal(await page.getByText(attack,{exact:true}).count(),0);
  await page.reload();
  await page.evaluate(mountMapFixture,{attack,legacy:false});
  assert.equal(await imagery.isChecked(),true);
  assert.equal(await travel.isChecked(),true);

  await page.setViewportSize({width:320,height:568});
  await page.locator('[data-layout="phone"]').waitFor();
  await page.locator('[data-feature-toggle]').click();
  await page.evaluate(() => mapFixture.publish('ready'));
  await travel.scrollIntoViewIfNeeded();
  const panel = page.getByRole('complementary',{name:'Features'});
  assert.equal(await panel.evaluate(node => node.scrollWidth <= node.clientWidth),true);
  assert.ok((await travel.locator('..').boundingBox()).height >= 44);
  assert.equal(await page.evaluate(() => mapFixture.workbench.getMapLabelViewport() !== null),true);
  await page.screenshot({path:'build/map-controls-inspection/phone.png'});
  await page.getByRole('button',{name:'Reset map layers',exact:true}).press('Enter');
  assert.equal(await terrain.isChecked(),true);
  assert.equal(await travel.isChecked(),false);
  await page.getByRole('list',{name:'Travel legend'}).waitFor({state:'hidden'});
  await page.close();
});

test('workbench bridge preserves rendered evidence during supersession and fits only the visible scene', async t => {
  const {browser, url} = await browserFixture(t);
  const page = await browser.newPage({viewport: {width: 1440, height: 900}});
  await page.goto(new URL('/workbench-test.html', url).href);
  await page.evaluate(async () => {
    const {createRouteCodec} = await import('/ui/routes.js');
    const {mountWorkbench} = await import('/ui/workbench.js');
    const root = document.getElementById('test-workbench');
    const profiles = ['workstation', 'integrated_laptop', 'mobile_ar'];
    const routes = createRouteCodec({baseUrl: location.origin + '/', defaultAoi: 'place',
      places: {place: {profiles, defaultProfile: 'integrated_laptop'}}});
    const pending = new Map();
    const operations = [];
    const sample = {id: 'generator', origin: 'public', details: {name: 'Foundation asset', coordinates: '−10 m, 4 m'}};
    const bridge = {
      loadContext(request, context) { pending.set(request.contentProfile, context); },
      resize(rect) { operations.push(['resize', rect]); },
      fit(rect, options) { operations.push(['fit', rect, options]); },
      view(action) { operations.push(['view', action]); },
    };
    const workbench = mountWorkbench(root, {canvas: document.createElement('canvas'), bridge, routes,
      places: [['place', 'Test place']]});
    const publish = (profile, surface, label) => pending.get(profile).publish({version: 1, activeSurfaceId: surface,
      coverage: 'settled', items: [sample], evidence: {activeSurfaceId: surface, quality: {tone: 'warning', label}}});
    window.fixture = {workbench, pending, publish, operations};
  });
  const control = page.getByLabel('Content budget');
  await page.waitForFunction(() => window.fixture.pending.has('integrated_laptop'));
  await page.evaluate(() => window.fixture.publish('integrated_laptop', 'surface-a', 'Active surface warning A'));
  await page.getByText('Scene items', {exact:true}).click();
  await page.getByRole('button', {name: 'Foundation asset'}).click();
  await page.getByText('−10 m, 4 m').waitFor();
  await control.selectOption('workstation');
  await page.getByText(/Loading Test place · Workstation content budget.*Showing Test place · Laptop/).waitFor();
  await page.getByRole('button', {name: 'Active surface warning A'}).waitFor();
  await page.waitForFunction(() => {
    const {operations} = window.fixture;
    const initial = operations.find(([kind]) => kind === 'fit');
    const lastResize = operations.findLast(([kind]) => kind === 'resize');
    return initial && lastResize && lastResize[1].height < initial[1].height;
  });
  assert.equal(await page.evaluate(() => window.fixture.operations.filter(([kind]) => kind === 'fit').length), 1);
  await control.selectOption('mobile_ar');
  await page.waitForFunction(() => window.fixture.pending.has('mobile_ar'));
  await page.evaluate(() => {
    if (!window.fixture.pending.get('workstation').signal.aborted) throw new Error('superseded load was not aborted');
    window.fixture.publish('workstation', 'surface-b', 'Wrong late warning B');
    window.fixture.publish('mobile_ar', 'surface-c', 'Active surface warning C');
  });
  await page.getByRole('button', {name: 'Active surface warning C'}).waitFor();
  assert.equal(await page.getByText('Wrong late warning B').count(), 0);
  assert.equal(await page.evaluate(() => window.fixture.workbench.getState().selectedItem.id), 'generator');
  await page.locator('canvas').focus();
  await page.keyboard.press('ArrowLeft');
  assert.deepEqual(await page.evaluate(() => window.fixture.operations.at(-1)), ['view', {type: 'step', action: 'left', pan: false}]);
  assert.equal(await page.evaluate(() => window.fixture.operations.filter(([kind]) => kind === 'fit').length), 1);

  const verifyLabelClip = async () => {
    const result = await page.evaluate(async () => {
      const {workbench,operations} = window.fixture;
      const canvas = document.querySelector('canvas');
      const panel = document.querySelector('#workbench-detail');
      const toggle = document.querySelector('[data-feature-toggle]');
      const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
      await frame();
      await frame();
      const canvasRect = JSON.stringify(canvas.getBoundingClientRect());
      const initialCount = operations.length;
      const samples = [];
      const sample = () => {
        const label = workbench.getMapLabelViewport();
        const cover = panel.getClientRects()[0];
        const overlap = label && cover && label.left < cover.right - 0.01 && label.top < cover.bottom - 0.01 &&
          label.left + label.width > cover.left + 0.01 && label.top + label.height > cover.top + 0.01;
        return {label,overlap:Boolean(overlap),unchanged:JSON.stringify(canvas.getBoundingClientRect()) === canvasRect};
      };
      const advance = async () => {
        toggle.click();
        await frame();
        while (panel.getAnimations().some(animation => animation.playState === 'running')) {
          samples.push(sample());
          await frame();
        }
        samples.push(sample());
      };
      if (!panel.hidden) await advance();
      const closed = sample().label;
      await advance();
      const open = sample().label;
      await advance();
      const receded = sample().label;
      return {samples,closed,open,receded,newOperations:operations.slice(initialCount)};
    });
    assert.ok(result.samples.length > 3, 'sampled the animated panel');
    assert.ok(result.samples.every(({label,overlap,unchanged}) => label && !overlap && unchanged));
    assert.ok(result.open.width * result.open.height < result.closed.width * result.closed.height);
    assert.deepEqual(result.receded,result.closed);
    assert.deepEqual(result.newOperations,[]);
  };
  await verifyLabelClip();

  await page.setViewportSize({width: 1024, height: 768});
  await page.waitForFunction(() => document.getElementById('test-workbench').dataset.detail === 'sheet');
  await page.locator('[data-feature-toggle]').click();
  await page.getByRole('button', {name: 'Fit visible area'}).click();
  assert.equal(await page.evaluate(() => {
    const [, rect, {canvasRect, margin}] = window.fixture.operations.at(-1);
    return margin === 24 && rect.width * rect.height < canvasRect.width * canvasRect.height;
  }), true);
  await page.setViewportSize({width:390,height:844});
  await page.locator('[data-layout="phone"][data-detail="sheet"]').waitFor();
  await verifyLabelClip();
  await page.setViewportSize({width:844,height:390});
  await page.locator('[data-detail="focused"]').waitFor();
  await page.locator('.wb-help > summary').click();
  await page.locator('[data-feature-toggle]').click();
  assert.equal(await page.evaluate(() => document.querySelector('.wb-scene').inert &&
    window.fixture.workbench.getMapLabelViewport() === null),true);
  await page.evaluate(() => window.fixture.workbench.destroy());
  assert.equal(await page.locator('#test-workbench').evaluate(root => root.children.length), 0);
  await page.close();
});

test('local replay and terrain diagnostics run through C06 without changing the rendered surface', async t => {
  const {browser, url} = await browserFixture(t);
  const page = await browser.newPage({viewport: {width: 1440, height: 900}});
  const fixture = JSON.parse(await readFile(new URL('./fixtures/scene_state/v1/contract.json', import.meta.url), 'utf8'));
  const externalRequests = [];
  page.on('request', request => { if (new URL(request.url()).origin !== new URL(url).origin) externalRequests.push(request.url()); });
  await page.goto(new URL('/workbench-test.html', url).href);
  await page.evaluate(async fixture => {
    const {parseReplay} = await import('/replay.js');
    const {createRouteCodec} = await import('/ui/routes.js');
    const {mountWorkbench} = await import('/ui/workbench.js');
    const {context} = fixture;
    const routes = createRouteCodec({baseUrl: location.origin + '/', defaultAoi: context.aoiId,
      places: {[context.aoiId]: {profiles: ['integrated_laptop'], defaultProfile: 'integrated_laptop'}}});
    window.bridgeEvents = [];
    const bridge = {
      loadContext(request, {publish}) {
        window.bridgeEvents.push(['load', request.generation]);
        publish({version: 1, activeSurfaceId: 'replay-grid', coverage: 'settled', items: [], replayContext: context,
          syntheticReplay: parseReplay(JSON.stringify(fixture.replay), context),
          analysis: {grid: fixture.analysis.grid, crs: context.crs},
          provenance: {horizontalCrs: context.crs, verticalDatum: context.verticalDatum},
          streaming: {activeSurfaceId: 'replay-grid', coverage: 'Partial fixture coverage', receivedBytes: 20,
            unavailable: [{id: 'sample-chunk', label: 'Sample region', reason: 'Fixture unavailable', retryable: true}]}});
      },
      retryChunk(id, rendered) { window.bridgeEvents.push(['retry', id, rendered.activeSurfaceId]); },
    };
    window.workbench = mountWorkbench(document.getElementById('test-workbench'), {canvas: document.createElement('canvas'),
      bridge, routes, places: [[context.aoiId, 'Test place']], history: window.history});
  }, fixture);
  await page.getByRole('checkbox', {name: 'Replay marker', exact: true}).check();
  await page.getByText('Synthetic demo: smooth movement between recorded fixes. Choose 60x for a faster tour.',{exact:true}).waitFor();
  const file = page.getByLabel('Import local replay');
  const local = structuredClone(fixture.replay);
  for (const event of local.events) {
    event.payload.label = '<Private replay label>';
    event.sourceId = 'private-source-' + event.sourceId;
  }
  const {parseReplay,replayAt} = await import('../viewer/src/replay.js');
  const dataset = parseReplay(JSON.stringify(local),fixture.context);
  const held = replayAt(dataset,Math.max(...dataset.events.map(event => event.timeMs))+60000)[0];
  await file.setInputFiles({name: 'private-sentinel.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(local))});
  await page.getByText('Local replay loaded').waitFor();
  await page.getByLabel('Simulated time').focus();
  await page.keyboard.press('End');
  await page.getByText(/Track stale/).waitFor();
  const retained = page.locator('[aria-label="Retained replay event"]');
  const source = retained.getByText(held.sourceId,{exact:true});
  await source.waitFor();
  const stamp = new Date(held.timeMs).toISOString();
  assert.equal(await retained.locator('time').getAttribute('datetime'),stamp);
  await page.getByText('Updates become stale after 30 simulated seconds.',{exact:true}).waitFor();
  await file.setInputFiles({name: 'wrong.json', mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify({...local, crs: 'EPSG:32610'}))});
  await page.getByText(/crs: does not match current terrain/).waitFor();
  assert.match(await page.getByLabel('Replay track').locator('option:checked').textContent(), /<Private replay label>/);
  await source.waitFor();
  assert.equal(await retained.locator('time').textContent(),stamp);
  await page.getByRole('button', {name: 'Evidence', exact: true}).click();
  await page.goBack();
  await page.getByText(/Track stale/).waitFor();
  assert.equal(await page.evaluate(() => JSON.stringify([location.href, history.state, localStorage, sessionStorage])
    .includes('private-sentinel')), false);
  assert.equal(await page.evaluate(() => JSON.stringify([location.href, history.state, localStorage, sessionStorage])
    .includes('Private replay label')), false);
  assert.equal(await page.evaluate(() => JSON.stringify([location.href, history.state, localStorage, sessionStorage])
    .includes('private-source-')),false);

  await page.getByText('Terrain cross-section', {exact: true}).click();
  for (const [side, point] of [['Start', fixture.analysis.start], ['End', fixture.analysis.end]]) {
    for (const [axis, label] of [['x', 'East X'], ['y', 'Elevation Y'], ['z', 'South Z']]) {
      await page.getByLabel(`${side} ${label} (m)`).fill(String(point[axis]));
    }
  }
  await page.getByRole('button', {name: 'Analyze terrain'}).click();
  await page.getByText('Terrain-only result · blocked').waitFor();
  await page.getByText('Source vertical uncertainty unknown.').waitFor();
  await page.getByText('Model exclusions include vegetation, structures, refraction and sensor characteristics.',{exact:true}).waitFor();
  await page.getByText('Source and provenance', {exact: true}).click();
  await page.getByText('NAVD88', {exact: true}).waitFor();
  await page.getByText('Streaming coverage', {exact: true}).click();
  await page.getByRole('button', {name: 'Retry Sample region'}).click();
  assert.deepEqual(await page.evaluate(() => window.bridgeEvents), [['load', 1], ['retry', 'sample-chunk', 'replay-grid']]);
  assert.deepEqual(externalRequests, []);
  await page.evaluate(() => window.workbench.destroy());
  await page.close();
});
