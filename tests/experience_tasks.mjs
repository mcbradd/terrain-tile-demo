import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {checkProvenanceTask,checkOperationsTask} from './experience_evidence_tasks.mjs';

export const TASK_IDS = Array.from({length:15},(_, index) => 'T' + String(index+1).padStart(2,'0'));
export const TRANSITION_IDS = Array.from({length:6},(_, index) => 'P' + String(index+1).padStart(2,'0'));
export const PLANNED_VIEWPORTS = [
  [1440,900],[2048,993],[1280,720],[1024,768],[768,1024],[390,844],[320,568],[844,390],[720,844],
  [719,844],[1199,900],[1200,900],[1200,719],[1200,720],[844,480],[844,481],
];
const navigation = page => page.getByRole('navigation',{name:'Workbench'});
const button = (page,name) => page.getByRole('button',{name,exact:true});
const layer = (page,name) => page.getByRole('checkbox',{name});
const routeButton = (page,name) => navigation(page).getByRole('button',{name,exact:true});
const app = page => page.evaluate(() => window.tilepipe.workbench.getState());
const pose = page => page.evaluate(() => window.tilepipe.camera.position.toArray());
const camera = page => page.evaluate(() => {
  const {camera,controls} = window.tilepipe;
  return {eye:camera.position.toArray(),target:controls.target.toArray(),orientation:camera.quaternion.toArray(),
    fov:camera.fov,zoom:camera.zoom,projection:camera.projectionMatrix.toArray()};
});
const framing = async page => {const {eye,target} = await camera(page);return {eye,target};};
const isFocused = locator => locator.evaluate(element => element === document.activeElement);
const sceneSizeReady = page => page.waitForFunction(() => {
  const canvas = document.getElementById('view');
  const {width,height} = canvas.getBoundingClientRect();
  return width > 0 && height > 0 && Math.abs(canvas.width-width*devicePixelRatio)<1 &&
    Math.abs(canvas.height-height*devicePixelRatio)<1;
});
const retry = page => button(page,'Retry terrain');
const shown = async locator => {await locator.waitFor({state:'visible',timeout:12000});};
export const settled = page => page.waitForFunction(() => {
  const renderer = window.tilepipe;
  const state = renderer?.workbench?.getState();
  return state?.contextRequest.status === 'ready' && state.renderedContext?.coverage === 'settled' &&
    renderer.frameSurface?.id === state.renderedContext.activeSurfaceId;
},{},{polling:100,timeout:process.env.TERRAIN_HOSTED_CANDIDATE === '1' ? 40000 : 15000});
const held = () => {
  let release;
  const promise = new Promise(resolve => {release=resolve;});
  return {promise,release};
};

async function scene(page,url) {
  await page.goto(url.href);
  await settled(page);
}

async function panel(page) {
  if ((await page.locator('#workbench').getAttribute('data-detail-visible')) !== 'true') {
    const toggle=button(page,'Show features');
    if (!await toggle.isVisible()) await page.locator('.wb-help > summary').click();
    await toggle.click();
  }
  await shown(page.getByRole('complementary',{name:'Features'}));
}

async function sceneItems(page, touch = false) {
  const items = page.locator('.wb-scene-items');
  if (await items.getAttribute('open') === null) {
    const summary = items.locator('summary').first();
    if (touch) await summary.tap();
    else await summary.press('Enter');
  }
}

async function pick(page) {
  await panel(page);
  await sceneItems(page);
  await page.getByRole('list',{name:'Selectable features'}).getByRole('button').first().click();
  const state = await app(page);
  assert.ok(state.selectedItem);
  return state.selectedItem;
}

async function readRecords(location) {
  const response = await fetch(location,{redirect:'error'});
  assert.equal(response.ok,true,location);
  const bytes = Buffer.from(await response.arrayBuffer());
  return {bytes,sha256:createHash('sha256').update(bytes).digest('hex')};
}

async function workflowChapter(page,index,title) {
  await button(page,'Guide').press('Enter');
  await button(page,'3-minute workflow').press('Enter');
  await page.locator('#wb-guide-panel').getByRole('button',{name:'Pause',exact:true}).press('Enter');
  for (let i = 0; i < index; i += 1) await button(page,'Next').press('Enter');
  await shown(page.getByRole('heading',{name:title,exact:true}));
}

async function makeWarning(page) {
  const canvas = page.locator('canvas#view');
  await canvas.focus();
  for (let click = 0; click < 30; click += 1) await page.keyboard.press('+');
  await shown(page.getByRole('button',{name:/Quality warning/}));
  // Evidence is published on a slower cadence than camera updates.
  await page.waitForFunction(() => {
    const {camera,controls,workbench} = window.tilepipe;
    const state = workbench.getState();
    const receipt = state.evidenceState;
    const focalDistance = Math.max(camera.position.distanceTo(controls.target),0.01).toFixed(2);
    return receipt?.activeSurfaceId === state.renderedContext?.activeSurfaceId &&
      receipt?.quality?.tone === 'warning' && receipt.quality.detail.includes(`· ${focalDistance} m focal distance ·`);
  });
}

function ownContext(page,base,query) {
  return scene(page,new URL(query,base));
}

async function inspectGenerator(page) {
  await routeButton(page,'Assets').click();
  const result = page.getByRole('button',{name:/Inspect.*generator/i});
  await shown(result);
  await result.click();
  await shown(page.getByRole('tab',{name:'Material',exact:true}));
}

async function replayPanel(page) {
  await panel(page);
  const replay = page.locator('[data-wb-replay]');
  await page.getByRole('checkbox',{name:'Replay marker',exact:true}).check();
  return replay;
}

async function switchProfiles(page,{onStage = () => {}} = {}) {
  await panel(page);
  const renderedEvidence = () => page.waitForFunction(() => {
    const state = window.tilepipe.workbench.getState();
    return state.evidenceState?.activeSurfaceId === state.renderedContext?.activeSurfaceId &&
      /\btriangles$/.test(state.evidenceState?.resources?.label ?? '') &&
      /Calculated focal-depth bound/.test(state.evidenceState?.quality?.detail ?? '');
  });
  await renderedEvidence();
  const original = await app(page);
  const initialCamera = await framing(page);
  const budgets = page.getByLabel('Content budget');
  const chunks = /\/terrain_c[0-3]_[0-3]_lod[0-4]\.glb$/;
  const gate = held();
  const seen = held();
  const compare = page.locator('.wb-budget-comparison');
  async function sameSurface(before) {
    const state = await app(page);
    assert.equal(state.renderedContext.activeSurfaceId,before.renderedContext.activeSurfaceId);
    assert.deepEqual(await framing(page),initialCamera);
    assert.equal(state.displayPreview,original.displayPreview);
    assert.equal(state.actualSessionBlend,original.actualSessionBlend);
    assert.equal(state.evidenceState?.activeSurfaceId,state.renderedContext.activeSurfaceId);
    assert.ok(state.evidenceState.resources);
  }
  const block = async request => {
    seen.release();
    await gate.promise;
    await request.continue().catch(() => {});
  };
  await compare.getByText('Compare budgets',{exact:true}).click();
  await shown(compare.getByText(/Warning boundary: 4 px/i));
  await page.route(chunks,block);
  try {
    await budgets.selectOption('mobile_ar');
    await seen.promise;
    assert.equal((await app(page)).contentProfile,'mobile_ar');
    await shown(page.locator('.wb-loading').getByText(/Loading.*Mobile AR.*Showing.*Laptop/));
    await compare.getByRole('button',{name:'Mobile AR reference',exact:true}).click();
    await shown(compare.getByText('Requested profile is loading.',{exact:true}));
    await sameSurface(original);
    await onStage();
    await budgets.selectOption('workstation');
    assert.equal((await app(page)).contentProfile,'workstation');
    await sameSurface(original);
    gate.release();
    await settled(page);
    await renderedEvidence();
    const committed = await app(page);
    assert.equal(committed.renderedContext.contentProfile,'workstation');
    assert.notEqual(committed.renderedContext.activeSurfaceId,original.renderedContext.activeSurfaceId);
    assert.equal(committed.selectedItem?.id,original.selectedItem?.id);
    await sameSurface(committed);
    await compare.getByRole('button',{name:'Workstation reference',exact:true}).click();
    await shown(compare.getByText(/Active profile: settled.*nominal references/));
    await onStage();
  } finally {
    gate.release();
    await page.unroute(chunks,block);
  }
  const committed = await app(page);
  const fail = route => route.fulfill({status:503,body:'Controlled replacement outage'});
  await page.route(chunks,fail);
  try {
    await budgets.selectOption('integrated_laptop');
    await shown(retry(page));
    await shown(page.locator('.wb-loading').getByText(/Unable to load.*Laptop.*Showing.*Workstation/));
    await sameSurface(committed);
    await onStage();
  } finally {
    await page.unroute(chunks,fail);
  }
  await retry(page).click();
  await settled(page);
  await renderedEvidence();
  const recovered = await app(page);
  assert.equal(recovered.renderedContext.contentProfile,'integrated_laptop');
  await sameSurface(recovered);
  await onStage();
}

export async function layoutCases(page,base,config,variant,record) {
  const [width,height] = variant.viewport;
  const expected = width < 720 ? 'phone' : width >= 1200 && height >= 720 ? 'wide' : 'medium';
  const detail = height <= 480 ? 'focused' : expected === 'wide' ? 'dock' : 'sheet';
  await ownContext(page,base,'?profile=mobile_ar');
  if (variant.textScale) await page.evaluate(scale => {
    document.documentElement.style.setProperty('--wb-body-size',14*scale+'px');
    document.documentElement.style.setProperty('--wb-meta-size',12*scale+'px');
  },variant.textScale);
  const shell = page.locator('#workbench');
  const assertLayout = async () => {
    assert.equal(await shell.getAttribute('data-layout'),expected);
    assert.equal(await shell.getAttribute('data-detail'),detail);
    assert.equal(await shell.getAttribute('data-density'),variant.pointer === 'touch' ? 'comfortable' : 'compact');
    const layout = await page.evaluate(() => {
      const selectors = ['.wb-context .wb-place-select','.wb-context .wb-guide-entry','.wb-nav'];
      return selectors.map(selector => {
        const found = document.querySelector(selector);
        const {left,right,top,bottom,width,height} = found.getBoundingClientRect();
        return {left,right,top,bottom,width,height,scrollWidth:found.scrollWidth,clientWidth:found.clientWidth};
      });
    });
    for (const rect of layout) {
      assert.ok(rect.left >= -1 && rect.right <= width+1 && rect.top >= -1 && rect.bottom <= height+1);
      assert.ok(rect.width > 0 && rect.height > 0);
    }
    if (variant.pointer === 'touch') assert.ok(layout[1].height >= 44);
  };
  await record('L01',async () => {
    await assertLayout();
    const area = await page.locator('#view').boundingBox();
    const heightFloor = expected === 'phone' ? 0.5 : 0.45;
    assert.ok(area.x >= -1 && area.x + area.width <= width+1 &&
      area.width >= width*0.55 && area.height >= height*heightFloor,
      `canvas ${area.width}×${area.height} within ${width}×${height} viewport`);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth),width,' no horizontal viewport overflow');
    await shown(page.getByLabel('Scene scale at the focal point',{exact:true}));
    const inside = await page.evaluate(() => {
      const v = window.tilepipe;
      const {width,height} = document.querySelector('#view').getBoundingClientRect();
      const max = v.tile.extent_m/(2*v.tile.table.scale);
      const top = (v.tile.height.max-v.tile.height.min)*v.exaggeration/v.tile.table.scale + 0.01;
      const corners = [-max,max].flatMap(x=>[-max,max].flatMap(z=>[0.01,top].map(y=>[x,y,z])));
      return corners.every(([x,y,z]) => {
        const point = v.camera.position.clone().set(x,y,z).project(v.camera);
        return (point.x + 1)*width/2 >= 23 && (point.x + 1)*width/2 <= width-23 &&
          (1-point.y)*height/2 >= 23 && (1-point.y)*height/2 <= height-23;
      });
    });
    assert.equal(inside,true,'nominal table bounds fit inside visible canvas');
    return ['open Scene','read place and verify unobscured nominal terrain bounds'];
  });
  await record('L02',async () => {
    await panel(page);
    await assertLayout();
    const contours = layer(page,'Contours');
    if (variant.pointer === 'touch') {
      await contours.evaluate(input => input.addEventListener('pointerdown',event => {
        input.dataset.receivedTouch = String(event.isTrusted && event.pointerType === 'touch');
      },{once:true}));
      await contours.tap();
      assert.equal(await contours.getAttribute('data-received-touch'),'true');
    } else {
      await contours.focus();
      await page.keyboard.press('Space');
    }
    assert.equal((await app(page)).overlays.contours,false);
    return ['open Features','focus Contours',variant.pointer === 'touch' ? 'toggle with trusted touch' : 'toggle via Space'];
  });
  await record('L03',async () => {
    await pick(page);
    await shown(button(page,'Inspect asset'));
    assert.ok((await app(page)).selectedItem.details.assetId);
    const inspector = page.locator('.wb-selection');
    const thumbnail = inspector.getByRole('img');
    await shown(thumbnail);
    await thumbnail.evaluate(image => image.decode());
    assert.ok((await thumbnail.getAttribute('alt'))?.includes('asset library'));
    await inspector.getByText('Technical details',{exact:true}).click();
    await shown(inspector.getByText('Scene mesh triangles',{exact:true}));
    return ['choose a feature','read actual thumbnail and technical details','find studio action'];
  });
  await record('L04',async () => {
    if ((await shell.getAttribute('data-detail-visible')) === 'true') {
      await page.getByRole('button',{name:detail==='focused'?'Back':'Hide features',exact:true}).click();
    }
    await makeWarning(page);
    assert.match((await app(page)).evidenceState.quality.detail,/4 px boundary/);
    return ['close scene details','zoom with the keyboard','read the calculated warning'];
  });
  await record('L06',async () => {
    await page.getByRole('button',{name:/Quality warning/}).click();
    await shown(page.getByRole('heading',{name:'Evidence',exact:true}));
    await shown(page.locator('.wb-evidence-current').getByText(/Calculated focal-depth bound/));
    await assertLayout();
    return ['open warning Evidence','read calculated/current conditions independently'];
  });
  await record('L05',async () => {
    const alternate = Object.keys(config.aois).find(aoi => aoi !== config.aoi);
    await page.route('**/data/' + alternate + '/startup.json',request => request.fulfill({status:503,body:'Fixture outage'}));
    await routeButton(page,'Scene').click();
    await page.getByLabel('Place',{exact:true}).selectOption(alternate);
    await shown(retry(page));
    assert.equal((await app(page)).renderedContext.aoi,config.aoi);
    await page.unroute('**/data/' + alternate + '/startup.json');
    await retry(page).click();
    await settled(page);
    assert.equal((await app(page)).renderedContext.aoi,alternate);
    return ['request alternate place','handle fixture failure without replacing terrain','retry and settle at the alternate place'];
  });
}

async function checkCompanionFallback(page,base,context,{launch,direct = false} = {}) {
  const build = new URL('unity/Build/',base).href;
  const attempts = [];
  const onRequest = request => {if (request.url().startsWith(build)) attempts.push(request.url());};
  const browserContext = direct ? await page.context().browser().newContext() : page.context();
  browserContext.on('request',onRequest);
  const rejectBuild = route => route.fulfill({status:503,body:'Controlled Unity transfer failure'});
  await browserContext.route(build+'**',rejectBuild);
  let unity;
  try {
    if (direct) {
      unity = await browserContext.newPage();
      const target = new URL('unity/',base);
      target.search = new URLSearchParams(context);
      await unity.goto(target.href,{waitUntil:'domcontentloaded'});
    } else {
      launch ??= page.getByRole('link',{name:/Unity companion/});
      await shown(launch);
      const popup = page.waitForEvent('popup');
      await launch.press('Enter');
      unity = await popup;
    }
    await shown(unity.getByRole('heading',{name:'Unity terrain companion',exact:true}));
    assert.equal(attempts.length,0,'Unity starts only after opt-in');
    const requested = new URL(unity.url());
    assert.equal(requested.origin,base.origin);
    assert.equal(requested.pathname,new URL('unity/',base).pathname);
    const preserve = target => {
      const url = new URL(target);
      for (const [key,value] of Object.entries(context)) assert.equal(url.searchParams.get(key),value);
      return url;
    };
    preserve(requested.href);
    await unity.getByRole('button',{name:'Load Unity',exact:true}).press('Enter');
    await shown(unity.getByRole('button',{name:'Retry Unity',exact:true}));
    assert.ok(attempts.length > 0,'Deliberate Unity transfer fault executed');
    const media = unity.getByRole('link',{name:'Watch walkthrough recording',exact:true});
    assert.equal(preserve(await media.getAttribute('href')).pathname,new URL('walkthrough/',base).pathname);
    const evidence = unity.getByRole('link',{name:'Return to evidence',exact:true});
    assert.equal(preserve(await evidence.getAttribute('href')).pathname,new URL('report/',base).pathname);
    await media.press('Enter');
    await shown(unity.getByRole('button',{name:'Play walkthrough',exact:true}));
    await unity.getByRole('link',{name:'Back to evidence',exact:true}).press('Enter');
    await shown(unity.getByRole('heading',{name:'Evidence',exact:true}));
    preserve(unity.url());
    await settled(unity);
    assert.equal((await app(unity)).selectedItem?.id,context.item);
    return ['open exact Unity companion without transfer','opt in and force transfer failure',
      'open packaged walkthrough fallback','return to matching selection and profile'];
  } finally {
    await unity?.close();
    await browserContext.unroute(build+'**',rejectBuild);
    browserContext.off('request',onRequest);
    if (direct) await browserContext.close();
  }
}

export function taskFunctions(page,base,config,{resize = size => page.setViewportSize(size),pointer = page.mouse,networkPage = page,frozenOnly = false,mode = 'fixture',
  touchPage = () => page.context().browser().newPage({viewport:{width:390,height:844},hasTouch:true,reducedMotion:'reduce'})} = {}) {
  return {
    async T01() {
      await ownContext(page,base,'?profile=mobile_ar');
      const place = await page.locator('.wb-scene-title h1').textContent();
      assert.ok(place);
      await page.getByRole('button',{name:/Quality/}).click();
      await shown(page.getByRole('heading',{name:'Evidence',exact:true}));
      if (frozenOnly) {
        const release = page.locator('#release-status');
        await shown(release.getByText('Current release verification unavailable',{exact:true}));
        assert.equal(await release.getByText('Verified',{exact:true}).count(),0);
      }
      await page.goBack();
      const item = await pick(page);
      await page.getByRole('button',{name:'Hide features',exact:true}).click();
      assert.equal(await page.locator('#workbench').getAttribute('data-detail-visible'),'false');
      await makeWarning(page);
      const camera = await pose(page);
      await page.getByRole('button',{name:/Quality warning/}).click();
      await shown(page.locator('.wb-evidence-current').getByText(/Calculated focal-depth bound/));
      await page.goBack();
      await shown(page.getByRole('button',{name:/Quality warning/}));
      assert.equal((await app(page)).selectedItem.id,item.id);
      assert.deepEqual(await pose(page),camera);
      assert.equal(await page.locator('#workbench').getAttribute('data-detail-visible'),'false');
      return {counts:{openDefaultEvidence:1,openWarningEvidence:1},
        steps:['identify place and open Evidence','Back','select feature and close inspector','zoom deliberately','open warning Evidence',
          'Back restores exact warning and selection']};
    },
    async T02() {
      await scene(page,base);
      const counts = {fromScene:0,fromAssets:0};
      const activate = async (control,origin) => {await control.click();counts[origin] += 1;};
      await activate(routeButton(page,'Assets'),'fromScene');
      const inspect = page.getByRole('button',{name:/Inspect.*generator/i});
      await activate(inspect,'fromScene');
      const studio = page.locator('.wb-studio-canvas');
      await page.waitForFunction(() => !!document.querySelector('.wb-studio-canvas')?.dataset.lod);
      const before = await studio.getAttribute('data-lod');
      const view = JSON.parse(await studio.getAttribute('data-lod-view'));
      assert.equal(view.spinning,false);
      await page.getByLabel('LOD',{exact:true}).selectOption(before === '2' ? '1' : '2');
      await page.waitForFunction(before => document.querySelector('.wb-studio-canvas').dataset.lod !== before,before);
      assert.deepEqual(JSON.parse(await studio.getAttribute('data-lod-view')),view);
      await shown(page.getByRole('tab',{name:'Material',exact:true}));
      await button(page,'Back to assets').click();
      await activate(inspect,'fromAssets');
      await shown(studio);
      assert.ok(counts.fromScene<=3 && counts.fromAssets<=3);
      return {counts,steps:['Scene→Assets','Inspect portable generator','change LOD with identical camera, floor and lighting',
        'return to catalog','Inspect generator directly']};
    },
    async T03() {
      await ownContext(page,base,'?profile=integrated_laptop');
      await switchProfiles(page);
      const prior = await app(page);
      await page.getByLabel('Display preview').selectOption('optical-additive');
      const preview = await app(page);
      assert.equal(preview.renderedContext.activeSurfaceId,prior.renderedContext.activeSurfaceId);
      assert.equal(preview.contentProfile,prior.contentProfile);
      // The compare action changes profile immediately before pushing Evidence history.
      // All pending renderer and report requests must remain under the project root.
      const compare = page.locator('.wb-budget-comparison');
      await compare.getByRole('button',{name:'Workstation reference',exact:true}).click();
      await compare.getByRole('button',{name:'Evidence for Workstation',exact:true}).click();
      await settled(page);
      const linked = await app(page);
      assert.equal(linked.renderedContext.contentProfile,'workstation');
      assert.equal(new URL(page.url()).pathname,new URL('report/',base).pathname);
      assert.notEqual(linked.renderedContext.activeSurfaceId,prior.renderedContext.activeSurfaceId);
      const summary = page.locator('.wb-evidence-current');
      await shown(summary.getByText(/Calculated focal-depth bound/));
      assert.match(await summary.textContent(),new RegExp(linked.renderedContext.activeSurfaceId));
      return ['hold B and retain A with distinct requested/actual labels','supersede B and settle C, preserving camera',
        'force failed replacement and retry','switch preview without changing budget/surface',
        'follow linked budget into Evidence and check exact new committed quality record'];
    },
    async T04() {
      await scene(page,base);
      await panel(page);
      await page.getByRole('radio',{name:'Surface'}).check();
      await layer(page,'Streams').check();
      const sample = await page.evaluate(() => new Promise(resolve => {
        const v = window.tilepipe;
        const stop = v.observeFrames(frame => {
          if (frame.effective.baseMap === 'surface' && frame.effective.overlays.streams) {stop();resolve(frame);}
        });
      }));
      assert.equal(sample.effective.baseMap,'surface');
      return ['choose Surface','enable Streams','verify actual renderer submitted the composition'];
    },
    async T05() {
      await scene(page,base);
      const original = await app(page);
      const camera = await pose(page);
      await button(page,'Guide').click();
      await button(page,'30-second overview').click();
      await page.locator('#wb-guide-panel').getByRole('button',{name:'Pause',exact:true}).click();
      await button(page,'Next').click();
      await button(page,'Browse assets').click();
      await shown(page.getByRole('searchbox',{name:'Search assets'}));
      await button(page,'Exit guide').click();
      assert.equal((await app(page)).renderedContext.activeSurfaceId,original.renderedContext.activeSurfaceId);
      assert.deepEqual(await pose(page),camera);
      await button(page,'Guide').click();
      await button(page,'3-minute workflow').click();
      await page.getByLabel('Place',{exact:true}).selectOption(Object.keys(config.aois).find(id => id !== original.aoi));
      await page.locator('#wb-guide-panel').waitFor({state:'hidden'});
      await settled(page);
      return ['start overview','pause','browse asset library','exit to origin','start workflow','change place and verify no restart'];
    },
    async T06() {
      await scene(page,base);
      const state = await app(page);
      const doc = await page.evaluate(() => ({
        aoi:window.tilepipe.tile.tile_id,epsg:window.tilepipe.tile.crs.epsg,elevation:window.tilepipe.tile.height.min+5,
      }));
      const replay = await replayPanel(page);
      await shown(replay.getByText('Synthetic demo: smooth movement between recorded fixes. Choose 60x for a faster tour.',{exact:true}));
      const events = [0,1].map(sequence => ({sourceId:'private-fixture-src',sequence,timestamp:'2020-01-01T00:00:00Z',
        entityId:'private-fixture-id-'+sequence,payload:{x:5120+sequence,y:doc.elevation,z:5120,label:'Private fixture label '+sequence}}));
      const body = {version:1,aoiId:doc.aoi,crs:'EPSG:'+doc.epsg,verticalDatum:'NAVD88',units:'m',events};
      const network = [];
      const note = request => network.push({url:request.url(),method:request.method(),data:request.postData()});
      page.on('request',note);
      try {
        await replay.getByLabel('Import local replay').setInputFiles({name:'private-fixture.json',mimeType:'application/json',
          buffer:Buffer.from(JSON.stringify(body))});
        await shown(replay.getByText('Local replay loaded'));
        await shown(replay.getByText('Local replay · available only in this page',{exact:true}));
        const track = replay.getByLabel('Replay track',{exact:true});
        assert.equal(await track.locator('option').count(),2);
        const [,chosenId] = JSON.parse(await track.locator('option').last().getAttribute('value'));
        await track.press('End');
        assert.equal((await app(page)).replayState.selected.entityId,chosenId);
        await shown(replay.getByLabel('Retained replay event').getByText(events[0].sourceId,{exact:true}));
        assert.equal(await replay.locator('time').getAttribute('datetime'),'2020-01-01T00:00:00.000Z');
        await replay.getByLabel('Simulated time',{exact:true}).press('End');
        await shown(replay.getByText(/Track stale ·/));
        const previous = (await app(page)).replayState;
        await routeButton(page,'Assets').click();
        await routeButton(page,'Evidence').click();
        await page.goBack({waitUntil:'domcontentloaded'});
        assert.equal((await app(page)).taskRoute,'assets');
        await page.goBack({waitUntil:'domcontentloaded'});
        await shown(replay.getByText(/Track stale ·/));
        assert.deepEqual((await app(page)).replayState,previous);
        await replay.getByLabel('Import local replay').setInputFiles({name:'invalid.json',mimeType:'application/json',
          buffer:Buffer.from(JSON.stringify({...body,aoiId:'wrong-place'}))});
        await shown(replay.getByText(/aoiId: does not match/));
        assert.deepEqual((await app(page)).replayState,previous);
        assert.equal((await app(page)).renderedContext.activeSurfaceId,state.renderedContext.activeSurfaceId);
        assert.doesNotMatch(await page.evaluate(() => JSON.stringify([location.href,history.state,localStorage,sessionStorage])),
          /private-fixture|Private fixture label/);
        assert.doesNotMatch(JSON.stringify(network),/private-fixture|Private fixture label/);
        assert.ok(network.every(request => request.method === 'GET'));
        const fresh = await page.context().browser().newPage();
        try {
          await scene(fresh,new URL(page.url()));
          assert.notEqual((await app(fresh)).replayState?.kind,'local');
        } finally {await fresh.close();}
      } finally {page.off('request',note);}
      return ['identify built-in synthetic replay','import valid file and select an imported-only track','read UTC and source then seek stale',
        'navigate Assets/Evidence and Back','reject wrong-AOI file without changing time or terrain','check public URL, storage and request privacy'];
    },
    async T07() {
      await scene(page,base);
      const initial = await app(page);
      const sceneCanvas = page.locator('#view');
      const nominal = await framing(page);
      await sceneCanvas.press('ArrowLeft');
      const moved = await framing(page);
      assert.notDeepEqual(moved,nominal);
      const help = page.locator('.wb-help > summary');
      await help.press('Enter');
      await button(page,'Presenter view').press('Enter');
      const exit = button(page,'Exit presenter');
      await shown(exit);
      assert.equal(await isFocused(exit),true);
      assert.deepEqual(await framing(page),moved);
      await exit.press('Escape');
      assert.equal(await isFocused(help),true);
      assert.deepEqual(await framing(page),moved);
      await button(page,'Reset view').press('Enter');
      assert.notDeepEqual(await framing(page),moved);
      await shown(page.getByLabel('Scene scale at the focal point',{exact:true}));
      const guide = button(page,'Guide');
      await guide.press('Enter');
      await shown(button(page,'30-second overview'));
      await page.keyboard.press('Escape');
      assert.equal(await isFocused(guide),true);
      const place = page.getByLabel('Place',{exact:true});
      const aoi = Object.keys(config.aois).find(id => id !== initial.aoi);
      await place.press(aoi === Object.keys(config.aois)[0] ? 'Home' : 'End');
      await settled(page);
      assert.equal((await app(page)).renderedContext.aoi,aoi);
      await panel(page);
      await page.getByLabel('Content budget',{exact:true}).press('End');
      await settled(page);
      assert.equal((await app(page)).renderedContext.contentProfile,'mobile_ar');
      await layer(page,'Grid').focus();
      await page.keyboard.press('Space');
      assert.equal((await app(page)).overlays.grid,false);
      await sceneItems(page);
      const first = page.getByRole('list',{name:'Selectable features'}).getByRole('button').first();
      await first.focus();
      await page.keyboard.press('Enter');
      const item = (await app(page)).selectedItem;
      assert.ok(item);
      const quality = page.getByRole('button',{name:/^Quality · /});
      await quality.press('Enter');
      const route = page.getByRole('link',{name:'Full report',exact:true});
      await shown(route);
      const target = new URL(await route.getAttribute('href'));
      assert.equal(target.pathname,new URL(config.reports[aoi],base).pathname);
      await route.press('Enter');
      await page.waitForURL(url => url.pathname === target.pathname);
      await page.goBack({waitUntil:'domcontentloaded'});
      await shown(page.getByRole('heading',{name:'Evidence',exact:true}));
      await page.goBack({waitUntil:'domcontentloaded'});
      await settled(page);
      assert.equal((await app(page)).selectedItem.id,item.id);
      assert.equal((await app(page)).renderedContext.aoi,aoi);
      assert.equal((await app(page)).renderedContext.contentProfile,'mobile_ar');
      assert.match(await page.locator('#workbench').ariaSnapshot(),/navigation "Workbench"/);
      // The touch segment uses a separate context. Release the completed keyboard
      // scene before starting its software-rendered canvas.
      if (process.env.TERRAIN_HOSTED_CANDIDATE === '1') await page.close();
      const touch = await touchPage();
      try {
        await ownContext(touch,base,'?profile=mobile_ar');
        const controls = touch.locator('.wb-touch-tools');
        const summary = controls.locator('summary');
        await summary.tap();
        assert.equal(await controls.getByRole('radio',{name:'Select',exact:true}).isChecked(),true);
        await controls.getByRole('radio',{name:'Orbit',exact:true}).tap();
        assert.equal(await controls.getByRole('radio',{name:'Orbit',exact:true}).isChecked(),true);
        await controls.getByRole('radio',{name:'Pan',exact:true}).tap();
        assert.equal(await controls.getByRole('radio',{name:'Pan',exact:true}).isChecked(),true);
        const beforeZoom = await pose(touch);
        await button(touch,'Zoom in').tap();
        assert.notDeepEqual(await pose(touch),beforeZoom);
        await button(touch,'Close touch tools').tap();
        assert.equal(await isFocused(summary),true);
        await button(touch,'Show features').tap();
        await layer(touch,'Grid').tap();
        assert.equal((await app(touch)).overlays.grid,false);
        await sceneItems(touch, true);
        await touch.getByRole('list',{name:'Selectable features'}).getByRole('button').first().tap();
        const selected = (await app(touch)).selectedItem;
        assert.ok(selected);
        await button(touch,'Hide features').tap();
        await touch.getByRole('button',{name:/^Quality · /}).tap();
        await shown(touch.getByRole('heading',{name:'Evidence',exact:true}));
        await touch.goBack({waitUntil:'domcontentloaded'});
        await shown(touch.getByRole('button',{name:/^Inspect selected feature:/}));
        assert.equal((await app(touch)).selectedItem.id,selected.id);
      } finally {await touch.close();}
      return ['keyboard orbit, presenter entry/exit with stable world pose, Reset and scale readout','keyboard Guide, Escape and focus return',
        'keyboard AOI/profile, layer and selection','open exact per-AOI report and Back',
        'inspect named accessible navigation','trusted touch input modes, zoom, layer and selection','tap quality and Back retains selection'];
    },
    async T09() {
      await scene(page,base);
      await inspectGenerator(page);
      await page.getByRole('tab',{name:'Evidence'}).click();
      const descriptorLink = page.getByRole('link',{name:'Download asset descriptor',exact:true});
      const descriptorUrl = new URL(await descriptorLink.getAttribute('href'));
      const descriptor = await readRecords(descriptorUrl);
      const metadata = JSON.parse(descriptor.bytes);
      const authored = metadata.lods.find(row => row.n === 2);
      const authoredUrl = new URL(authored.file,descriptorUrl);
      const catalogUrl = new URL('data/entities/revisions.json',base);
      const catalog = await readRecords(catalogUrl);
      assert.equal((await readRecords(authoredUrl)).sha256,authored.sha256);
      const run = page.getByRole('button',{name:'Run validation',exact:true});
      const result = page.getByRole('status',{name:'Portable validation result'});
      await run.press('Enter');
      await shown(result.getByText('Fixture failed',{exact:true}));
      await shown(result.getByText(/ENTD-01 · LOD 2 mesh · 401 \/ 400 triangles/));
      await shown(result.getByText(/^Rule evaluation · \d+\.\d{2} ms \(download excluded\)$/));
      const observedDigest = () => result.locator('[data-fixture-sha256]').getAttribute('data-fixture-sha256');
      assert.match(await observedDigest(),/^[a-f0-9]{64}$/);
      assert.notEqual(await observedDigest(),authored.sha256);
      await button(page,'Use corrected fixture').press('Enter');
      await shown(result.getByText('Fixture passed',{exact:true}));
      await shown(result.getByText(/ENTD-01 · LOD 2 mesh · 400 \/ 400 triangles/));
      await shown(result.getByText('Before 401 triangles · After 400 triangles',{exact:true}));
      await shown(result.getByText(/^Rule evaluation · \d+\.\d{2} ms \(download excluded\)$/));
      assert.equal(await observedDigest(),authored.sha256);
      assert.equal((await readRecords(authoredUrl)).sha256,authored.sha256);
      assert.equal((await readRecords(descriptorUrl)).sha256,descriptor.sha256);
      assert.equal((await readRecords(catalogUrl)).sha256,catalog.sha256);
      const blender = page.getByRole('link',{name:'Blender validation evidence',exact:true});
      await shown(blender);
      const native = JSON.parse((await readRecords(new URL(await blender.getAttribute('href')))).bytes);
      assert.equal(native.kind,'candidate-blender-ui');
      const recording = page.getByRole('link',{name:'Recorded Blender validation and export (new tab)',exact:true});
      await shown(recording);
      const recorded = new URL(await recording.getAttribute('href'));
      assert.equal(recorded.origin,base.origin);
      assert.equal(recorded.pathname,new URL('walkthrough/',base).pathname);
      assert.equal(recorded.searchParams.get('chapter'),'asset-workflow');
      const opened = page.context().waitForEvent('page');
      await recording.press('Enter');
      const player = await opened;
      try {
        const chapters = player.getByRole('navigation',{name:'Walkthrough chapters',exact:true});
        await shown(chapters.locator('button[aria-current="true"]'));
        assert.equal(new URL(player.url()).searchParams.get('chapter'),'asset-workflow');
        const video = player.locator('video');
        assert.equal(await video.getAttribute('src'),null);
        const chapterData = JSON.parse((await readRecords(new URL('media/chapters.json',base))).bytes);
        const start = chapterData.chapters.find(chapter => chapter.id==='asset-workflow').start;
        await video.evaluate(element => {
          element.addEventListener('seeked',() => {element.dataset.observedSeek=String(element.currentTime);},{once:true});
        });
        await button(player,'Play walkthrough').press('Enter');
        await player.waitForFunction(() => Number.isFinite(Number(document.querySelector('video')?.dataset.observedSeek)));
        assert.ok(Math.abs(Number(await video.getAttribute('data-observed-seek'))-start)<=.25);
        await player.getByRole('link',{name:'Back to evidence',exact:true}).press('Enter');
        await shown(player.getByRole('heading',{name:'Evidence',exact:true}));
        const returned = new URL(player.url());
        for (const key of ['aoi','profile','item']) assert.equal(returned.searchParams.get(key),recorded.searchParams.get(key));
        await settled(player);
        assert.equal((await app(player)).selectedItem?.id,recorded.searchParams.get('item'));
      } finally {await player.close();}
      return ['inspect generator and original authored bytes','show named 401-triangle rule failure with isolated hash',
        'correction automatically rechecks exact released GLB and reports changed cost',
        'verify unchanged descriptor/catalog and open independently bound Blender evidence and recorded chapter'];
    },
    T11() {return checkProvenanceTask({page,base,config,mode});},
    T12() {return checkOperationsTask({page,base,config,mode});},
    async T15() {
      await ownContext(page,base,'?profile=mobile_ar');
      const item = await pick(page);
      const current = await app(page);
      const view = await camera(page);
      await workflowChapter(page,3,'Unity companion');
      const launch = page.getByRole('link',{name:/^Open Unity companion/});
      const context = {aoi:current.aoi,profile:current.contentProfile,item:item.id};
      const guide = await checkCompanionFallback(page,base,context,{launch});
      await shown(page.getByRole('heading',{name:'Unity companion',exact:true}));
      assert.equal(await isFocused(launch),true);
      assert.deepEqual(await camera(page),view);
      assert.equal((await app(page)).selectedItem.id,item.id);
      await button(page,'Exit guide').press('Enter');
      const direct = await checkCompanionFallback(page,base,context,{direct:true});
      return ['launch Unity from workflow guide',...guide,'return to same paused chapter and focused link',
        'load direct Unity subroute',...direct];
    },
    async P01() {
      await ownContext(page,base,'?profile=integrated_laptop');
      const replay = await replayPanel(page);
      await shown(replay.getByText('Synthetic demo: smooth movement between recorded fixes. Choose 60x for a faster tour.',{exact:true}));
      await replay.getByRole('button',{name:'Play',exact:true}).click();
      const original = (await app(page)).replayState;
      let last = original.clock.timeMs;
      await switchProfiles(page,{async onStage() {
        const current = (await app(page)).replayState;
        assert.equal(current.kind,'synthetic');
        assert.equal(current.clock.playing,true);
        assert.ok(current.clock.timeMs >= last);
        last = current.clock.timeMs;
        assert.equal(current.selected.sourceId,original.selected.sourceId);
        assert.equal(current.selected.entityId,original.selected.entityId);
      }});
      await replay.getByRole('button',{name:'Pause',exact:true}).click();
      assert.equal((await app(page)).replayState.clock.playing,false);
      return ['play synthetic replay','hold/supersede/commit/fail/retry content budgets with actual surface checks',
        'retain time and selected source/entity at each stage','pause without resetting clock'];
    },
    async P02() {
      await scene(page,base);
      const selected = await pick(page);
      await sceneSizeReady(page);
      const original = await app(page);
      const view = await camera(page);
      await page.getByLabel('Display preview').selectOption('optical-additive');
      await sceneSizeReady(page);
      const result = await app(page);
      assert.equal(result.displayPreview,'optical-additive');
      assert.equal(result.actualSessionBlend,original.actualSessionBlend);
      assert.deepEqual(result.overlays,original.overlays);
      assert.equal(result.selectedItem.id,selected.id);
      assert.equal(result.selectedItem.revision,selected.revision);
      assert.equal(result.renderedContext.activeSurfaceId,original.renderedContext.activeSurfaceId);
      const {projection:beforeProjection,...beforePose} = view;
      const {projection:afterProjection,...afterPose} = await camera(page);
      // A visible preview cue can change the usable canvas aspect, but never the world pose or vertical optics.
      assert.deepEqual(afterPose,beforePose);
      assert.equal(afterProjection[5],beforeProjection[5]);
      return ['select actual scene asset','switch preview','verify exact camera, selection/revision, overlay and surface identity'];
    },
    async P03() {
      await ownContext(page,base,'?profile=mobile_ar');
      await resize({width:390,height:844});
      await page.waitForFunction(() => document.getElementById('workbench').dataset.layout === 'phone');
      const item = await pick(page);
      const prior = await app(page);
      const other = Object.keys(config.aois).find(id => id !== config.aoi);
      const heldRequest = held();
      const requested = held();
      const path = '**/data/' + other + '/startup.json';
      const holdPlace = async route => {requested.release();await heldRequest.promise;await route.continue().catch(() => {});};
      await networkPage.route(path,holdPlace);
      try {
        await page.getByLabel('Place',{exact:true}).selectOption(other);
        await requested.promise;
        await shown(page.locator('.wb-loading').getByText(/Loading.*Showing/));
        assert.equal((await app(page)).renderedContext.activeSurfaceId,prior.renderedContext.activeSurfaceId);
        assert.equal((await app(page)).selectedItem.id,item.id);
        heldRequest.release();
        await settled(page);
      } finally {
        heldRequest.release();
        await networkPage.unroute(path,holdPlace);
      }
      const after = await app(page);
      assert.equal(after.renderedContext.aoi,other);
      assert.notEqual(after.renderedContext.activeSurfaceId,prior.renderedContext.activeSurfaceId);
      if (after.selectedItem) {
        assert.equal(after.selectedItem.id,item.id);
        assert.notEqual(after.selectedItem.details.coordinates,item.details.coordinates);
      } else {
        await shown(page.getByText('Selection unavailable in this context',{exact:true}));
        await sceneItems(page);
        await shown(page.getByRole('list',{name:'Selectable features'}));
        assert.equal(await page.locator('.wb-selection img').count(),0);
      }
      assert.equal(await page.locator('#workbench').getAttribute('data-detail-visible'),'true');
      return ['select feature in phone sheet','hold other place startup while retaining visible old identity',
        'settle matching terrain','retain same item with fresh details or clearly offer recovery'];
    },
    async P04() {
      await scene(page,base);
      await panel(page);
      const content = page.getByLabel('Content budget');
      await content.focus();
      await resize({width:844,height:390});
      await page.waitForFunction(() => document.getElementById('workbench').dataset.detail === 'focused');
      assert.equal(await content.evaluate(el => document.activeElement===el),true);
      await resize({width:1440,height:900});
      await page.waitForFunction(() => document.getElementById('workbench').dataset.detail === 'dock');
      const grid = layer(page,'Grid');
      await grid.scrollIntoViewIfNeeded();
      const box = await grid.boundingBox();
      const identity = (await app(page)).renderedContext.activeSurfaceId;
      await pointer.move(box.x+box.width/2,box.y+box.height/2);
      await pointer.down();
      try {
        await resize({width:390,height:430});
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        assert.equal(await page.locator('#workbench').getAttribute('data-detail'),'dock');
      } finally {
        await pointer.move(20,100);
        await pointer.up();
      }
      await page.waitForFunction(() => document.getElementById('workbench').dataset.detail === 'focused');
      await shown(grid);
      assert.equal((await app(page)).renderedContext.activeSurfaceId,identity);
      return ['focus selector in wide inspector','resize to short landscape and retain logical focus',
        'hold a trusted pointer in the inspector','resize for virtual keyboard and defer adaptation until release'];
    },
    async P06() {
      await ownContext(page,base,'?profile=mobile_ar');
      const item = await pick(page);
      await makeWarning(page);
      const view = await camera(page);
      const before = await app(page);
      const context = {aoi:before.aoi,profile:before.contentProfile,item:item.id};
      const restore = async () => {
        await routeButton(page,'Scene').press('Enter');
        await shown(page.getByRole('button',{name:/Quality warning/}));
        const state = await app(page);
        assert.deepEqual(await camera(page),view);
        assert.equal(state.selectedItem.id,item.id);
        assert.equal(state.renderedContext.activeSurfaceId,before.renderedContext.activeSurfaceId);
        assert.deepEqual(state.evidenceState?.quality,before.evidenceState?.quality);
      };
      await page.getByRole('button',{name:/Quality warning/}).click();
      const fallback = await checkCompanionFallback(page,base,context);
      await restore();
      await page.getByRole('button',{name:/Quality warning/}).press('Enter');
      const launch = page.getByRole('link',{name:/Walkthrough and transcript/});
      await shown(launch);
      const opened = page.waitForEvent('popup');
      await launch.press('Enter');
      const video = await opened;
      try {
        await shown(video.getByRole('button',{name:'Play walkthrough',exact:true}));
        await video.getByRole('link',{name:'Back to evidence',exact:true}).press('Enter');
        await shown(video.getByRole('heading',{name:'Evidence',exact:true}));
        const target = new URL(video.url());
        for (const [key,value] of Object.entries(context)) assert.equal(target.searchParams.get(key),value);
        await settled(video);
        assert.equal((await app(video)).selectedItem.id,item.id);
      } finally {await video.close();}
      assert.equal(await isFocused(launch),true);
      await restore();
      return ['zoom to genuine calculated warning',...fallback,'return to exact evaluation and pose',
        'open walkthrough and use its own return to matching Evidence','return to original warning and exact camera again'];
    },
  };
}
