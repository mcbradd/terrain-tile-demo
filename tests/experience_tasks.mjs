import assert from 'node:assert/strict';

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
const retry = page => button(page,'Retry terrain');
const shown = async locator => {await locator.waitFor({state:'visible',timeout:12000});};
export const settled = page => page.waitForFunction(() => {
  const renderer = window.tilepipe;
  const state = renderer?.workbench?.getState();
  return state?.contextRequest.status === 'ready' && state.renderedContext?.coverage === 'settled' &&
    renderer.frameSurface?.id === state.renderedContext.activeSurfaceId;
},{},{timeout:15000});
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
  if ((await page.locator('#workbench').getAttribute('data-detail-visible')) !== 'true') await button(page,'Layers').click();
  await shown(page.getByRole('complementary',{name:'Scene controls'}));
}

async function pick(page) {
  await panel(page);
  await page.getByRole('list',{name:'Selectable features'}).getByRole('button').first().click();
  const state = await app(page);
  assert.ok(state.selectedItem);
  return state.selectedItem;
}

async function makeWarning(page) {
  const canvas = page.locator('canvas#view');
  await canvas.focus();
  for (let click = 0; click < 30; click += 1) await page.keyboard.press('+');
  await shown(page.getByRole('button',{name:/Quality warning/}));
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
  if (await replay.getAttribute('open') === null) await replay.getByText('Replay',{exact:true}).click();
  return replay;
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
    assert.ok(area.width >= width*0.55 && area.height >= height*heightFloor,
      `canvas ${area.width}×${area.height} within ${width}×${height} viewport`);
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
    return ['open Layers','focus Contours',variant.pointer === 'touch' ? 'toggle with trusted touch' : 'toggle via Space'];
  });
  await record('L03',async () => {
    await pick(page);
    await shown(button(page,'Inspect asset'));
    assert.ok((await app(page)).selectedItem.details.assetId);
    return ['choose a feature','read scene inspector and its studio action'];
  });
  await record('L04',async () => {
    if ((await shell.getAttribute('data-detail-visible')) === 'true') {
      await page.getByRole('complementary',{name:'Scene controls'}).getByRole('button',{name:detail==='focused'?'Back':'Close',exact:true}).click();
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
    return ['request alternate place','handle fixture failure without replacing terrain','retry and settle'];
  });
}

async function checkCompanionFallback(page,base,context) {
  const launch = page.getByRole('link',{name:/Unity companion/});
  await shown(launch);
  const build = new URL('unity/Build/',base).href;
  const attempts = [];
  const onRequest = request => {if (request.url().startsWith(build)) attempts.push(request.url());};
  const browserContext = page.context();
  browserContext.on('request',onRequest);
  const rejectBuild = route => route.fulfill({status:503,body:'Controlled Unity transfer failure'});
  await browserContext.route(build+'**',rejectBuild);
  let unity;
  try {
    const popup = page.waitForEvent('popup');
    await launch.click();
    unity = await popup;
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
  }
}

export function taskFunctions(page,base,config,{resize = size => page.setViewportSize(size),frozenOnly = false} = {}) {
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
      await makeWarning(page);
      const camera = await pose(page);
      await page.getByRole('button',{name:/Quality warning/}).click();
      await shown(page.locator('.wb-evidence-current').getByText(/Calculated focal-depth bound/));
      await page.goBack();
      await shown(page.getByRole('button',{name:/Quality warning/}));
      assert.equal((await app(page)).selectedItem.id,item.id);
      assert.deepEqual(await pose(page),camera);
      return {counts:{openDefaultEvidence:1,openWarningEvidence:1},
        steps:['identify place and open Evidence','Back','select feature','zoom deliberately','open warning Evidence',
          'Back restores exact warning and selection']};
    },
    async T02() {
      await scene(page,base);
      await inspectGenerator(page);
      const studio = page.locator('.wb-studio-canvas');
      await page.waitForFunction(() => !!document.querySelector('.wb-studio-canvas')?.dataset.lod);
      const before = await studio.getAttribute('data-lod');
      await page.getByLabel('LOD',{exact:true}).selectOption(before === '2' ? '1' : '2');
      await page.waitForFunction(before => document.querySelector('.wb-studio-canvas').dataset.lod !== before,before);
      await button(page,'Back to assets').click();
      await page.getByRole('button',{name:/Inspect.*generator/i}).click();
      await shown(studio);
      return {counts:{fromScene:2,fromAssets:1},
        steps:['Scene→Assets','Inspect generator','change LOD','return to catalog','Inspect generator directly']};
    },
    async T03() {
      await ownContext(page,base,'?profile=integrated_laptop');
      const live = (await app(page)).renderedContext;
      const gate = held();
      const seen = held();
      await page.route(/\/terrain_c[0-3]_[0-3]_lod[0-4]\.glb$/,async request => {
        seen.release();
        await gate.promise;
        await request.continue().catch(() => {});
      });
      try {
        const budgets = page.getByLabel('Content budget');
        await budgets.selectOption('mobile_ar');
        await seen.promise;
        assert.equal((await app(page)).renderedContext.activeSurfaceId,live.activeSurfaceId);
        await budgets.selectOption('workstation');
        gate.release();
        await settled(page);
        const settledSurface = (await app(page)).renderedContext;
        assert.equal(settledSurface.contentProfile,'workstation');
        assert.notEqual(settledSurface.activeSurfaceId,live.activeSurfaceId);
        await page.getByLabel('Display preview').selectOption('optical-additive');
        assert.equal((await app(page)).renderedContext.activeSurfaceId,settledSurface.activeSurfaceId);
      } finally {
        gate.release();
        await page.unroute(/\/terrain_c[0-3]_[0-3]_lod[0-4]\.glb$/);
      }
      const beforeFailure = (await app(page)).renderedContext;
      const missing = /\/terrain_c[0-3]_[0-3]_lod[0-4]\.glb$/;
      await page.route(missing,request => request.fulfill({status:503,body:'Fixture replacement outage'}));
      await page.getByLabel('Content budget').selectOption('integrated_laptop');
      await shown(retry(page));
      assert.equal((await app(page)).renderedContext.activeSurfaceId,beforeFailure.activeSurfaceId);
      await page.unroute(missing);
      await retry(page).click();
      await settled(page);
      assert.equal((await app(page)).renderedContext.contentProfile,'integrated_laptop');
      return ['hold B canonical chunks','request C','release late B','verify C surface identity',
        'switch preview without replacing terrain','fail a later replacement','retry and settle'];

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
      await button(page,'Pause').click();
      await button(page,'Next').click();
      await button(page,'Open portable generator').click();
      await shown(page.getByRole('tab',{name:'Material'}));
      await button(page,'Exit guide').click();
      assert.equal((await app(page)).renderedContext.activeSurfaceId,original.renderedContext.activeSurfaceId);
      assert.deepEqual(await pose(page),camera);
      await button(page,'Guide').click();
      await button(page,'3-minute workflow').click();
      await page.getByLabel('Place',{exact:true}).selectOption(Object.keys(config.aois).find(id => id !== original.aoi));
      await page.locator('#wb-guide-panel').waitFor({state:'hidden'});
      await settled(page);
      return ['start overview','pause','open chapter studio','exit to origin','start workflow','change place and verify no restart'];
    },
    async T06() {
      await scene(page,base);
      const state = await app(page);
      const doc = await page.evaluate(() => ({
        aoi:window.tilepipe.tile.tile_id,epsg:window.tilepipe.tile.crs.epsg,elevation:window.tilepipe.tile.height.min+5,
      }));
      const replay = await replayPanel(page);
      const events = [{sourceId:'private-fixture-src',sequence:0,timestamp:'2020-01-01T00:00:00Z',
        entityId:'private-fixture-id',payload:{x:5120,y:doc.elevation,z:5120,label:'Private fixture label'}}];
      const body = {version:1,aoiId:doc.aoi,crs:'EPSG:'+doc.epsg,verticalDatum:'NAVD88',units:'m',events};
      const network = [];
      const note = request => network.push({url:request.url(),method:request.method(),data:request.postData()});
      page.on('request',note);
      try {
        await replay.getByLabel('Import local replay').setInputFiles({name:'private-fixture.json',mimeType:'application/json',
          buffer:Buffer.from(JSON.stringify(body))});
        await shown(replay.getByText('Local replay loaded'));
        assert.equal((await app(page)).replayState.selected.entityId,events[0].entityId);
        await routeButton(page,'Evidence').click();
        await page.goBack();
        assert.equal((await app(page)).replayState.selected.entityId,events[0].entityId);
        await replay.getByLabel('Import local replay').setInputFiles({name:'invalid.json',mimeType:'application/json',
          buffer:Buffer.from(JSON.stringify({...body,aoiId:'wrong-place'}))});
        await shown(replay.getByText(/aoiId: does not match/));
        assert.equal((await app(page)).replayState.selected.entityId,events[0].entityId);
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
      return ['import valid local file','inspect selected private track','navigate and Back','reject wrong-AOI file','check prior state and privacy'];
    },
    async T07() {
      await scene(page,base);
      await panel(page);
      await layer(page,'Grid').focus();
      await page.keyboard.press('Space');
      assert.equal((await app(page)).overlays.grid,false);
      const first = page.getByRole('list',{name:'Selectable features'}).getByRole('button').first();
      await first.focus();
      await page.keyboard.press('Enter');
      assert.ok((await app(page)).selectedItem);
      await button(page,'Guide').focus();
      await page.keyboard.press('Enter');
      await shown(button(page,'30-second overview'));
      await page.keyboard.press('Escape');
      return ['keyboard toggles layer','keyboard selects feature','keyboard opens guide','Escape restores control'];
    },
    async T09() {
      await scene(page,base);
      await inspectGenerator(page);
      await page.getByRole('tab',{name:'Evidence'}).click();
      const run = page.getByRole('button',{name:'Run validation',exact:true});
      await run.click();
      await shown(page.getByText('Fixture failed',{exact:true}));
      await shown(page.getByText(/401 \/ 400 triangles/i));
      const fixed = page.getByRole('button',{name:/Use corrected/});
      await fixed.click();
      await run.click();
      await shown(page.getByText('Fixture passed',{exact:true}));
      await shown(page.getByText(/400 \/ 400 triangles/i));
      const steps = ['inspect generator','show portable validation','derive and validate 401-triangle case',
        'choose and validate exact corrected 400-triangle case'];
      const blender = page.getByRole('link',{name:'Blender validation evidence',exact:true});
      await shown(blender);
      const evidence = await fetch(await blender.getAttribute('href'));
      assert.equal(evidence.ok,true);
      assert.equal((await evidence.json()).kind,'candidate-blender-ui');
      return [...steps,'open independently bound Blender validation record'];
    },
    async T11() {
      for (const aoi of Object.keys(config.aois)) {
        await ownContext(page,base,'?aoi=' + aoi);
        await panel(page);
        await page.getByText('Source and provenance',{exact:true}).click();
        const fields = await page.locator('[data-wb-provenance]').innerText();
        assert.match(fields,/NAVD88/);
        assert.match(fields,/NoData policy/);
        await routeButton(page,'Evidence').click();
        const evidence = await page.locator('.wb-evidence-provenance').innerText();
        const descriptor = await fetch(new URL('data/' + aoi + '/source-grid.json',base)).then(response => response.json());
        assert.ok(evidence.includes('EPSG:' + descriptor.crs.epsg));
        assert.ok(evidence.includes(descriptor.crs.vertical_datum));
      }
      return ['open both AOIs','compare Scene and Evidence source disclosures with typed source-grid metadata'];
    },
    async T12() {
      if (!config.asset_workflows) return {unavailable:'Published revision and Perforce producer records are required'};
      await ownContext(page,base,'report/');
      await shown(page.getByRole('heading',{name:'Asset revision history'}));
      await shown(page.getByRole('heading',{name:'Perforce workflow'}));
      assert.ok(await page.locator('#asset-revision-history li').count());
      await shown(page.getByText('Perforce workflow diagram',{exact:true}));
      return ['load public producer records','inspect revision rows','open Perforce workflow diagram'];
    },
    async T15() {
      await ownContext(page,base,'?profile=mobile_ar');
      const item = await pick(page);
      const current = await app(page);
      await routeButton(page,'Evidence').click();
      return checkCompanionFallback(page,base,{aoi:current.aoi,profile:current.contentProfile,item:item.id});
    },
    async P01() {
      await scene(page,base);
      const replay = await replayPanel(page);
      await shown(replay.getByText('Synthetic replay',{exact:true}));
      await replay.getByRole('button',{name:'Play',exact:true}).click();
      const original = (await app(page)).replayState;
      await page.getByLabel('Content budget').selectOption('mobile_ar');
      await settled(page);
      const current = (await app(page)).replayState;
      assert.equal(current.kind,'synthetic');
      assert.equal(current.clock.playing,true);
      assert.ok(current.clock.timeMs >= original.clock.timeMs);
      assert.equal(current.selected.sourceId,original.selected.sourceId);
      return ['play synthetic replay','change content budget','retain time, tracked source and transport state'];
    },
    async P02() {
      await scene(page,base);
      const selected = await pick(page);
      const original = (await app(page)).renderedContext;
      await page.getByLabel('Display preview').selectOption('optical-additive');
      assert.equal((await app(page)).selectedItem.id,selected.id);
      assert.equal((await app(page)).renderedContext.activeSurfaceId,original.activeSurfaceId);
      return ['select actual scene asset','switch preview','verify exact selection and surface identity'];
    },
    async P03() {
      await ownContext(page,base,'?profile=mobile_ar');
      await resize({width:390,height:844});
      await page.waitForFunction(() => document.getElementById('workbench').dataset.layout === 'phone');
      await panel(page);
      const other = Object.keys(config.aois).find(id => id !== config.aoi);
      await page.getByLabel('Place',{exact:true}).selectOption(other);
      await settled(page);
      assert.equal((await app(page)).renderedContext.aoi,other);
      assert.equal(await page.locator('#workbench').getAttribute('data-detail-visible'),'true');
      return ['open phone sheet','change place','keep sheet and settle correct terrain'];
    },
    async P04() {
      await scene(page,base);
      await panel(page);
      const content = page.getByLabel('Content budget');
      await content.focus();
      await resize({width:844,height:390});
      await page.waitForFunction(() => document.getElementById('workbench').dataset.detail === 'focused');
      assert.equal(await content.evaluate(el => document.activeElement===el),true);
      return ['focus selector in wide inspector','resize to short layout','retain logical focus'];
    },
    async P06() {
      await ownContext(page,base,'?profile=mobile_ar');
      const item = await pick(page);
      await makeWarning(page);
      const camera = await pose(page);
      await page.getByRole('button',{name:/Quality warning/}).click();
      const launch = page.getByRole('link',{name:/Walkthrough and transcript/});
      await shown(launch);
      const opened = page.waitForEvent('popup');
      await launch.click();
      const video = await opened;
      try {
        await shown(video.getByRole('button',{name:'Play walkthrough',exact:true}));
        await shown(video.getByRole('link',{name:'Back to evidence'}));
      } finally {await video.close();}
      await routeButton(page,'Scene').click();
      await shown(page.getByRole('button',{name:/Quality warning/}));
      assert.deepEqual(await pose(page),camera);
      assert.equal((await app(page)).selectedItem.id,item.id);
      const steps = ['zoom to real warning','open media in a new tab','return to exact warning and selection'];
      const current = await app(page);
      await routeButton(page,'Evidence').click();
      const fallback = await checkCompanionFallback(page,base,{aoi:current.aoi,profile:current.contentProfile,item:item.id});
      await routeButton(page,'Scene').click();
      await shown(page.getByRole('button',{name:/Quality warning/}));
      assert.deepEqual(await pose(page),camera);
      assert.equal((await app(page)).selectedItem.id,item.id);
      return [...steps,...fallback,'return to original warning and exact camera'];
    },
  };
}
