import assert from 'node:assert/strict';
import {launchStableBrowser} from './stable_browser.mjs';

export async function observeFit(browser,name,base) {
  const {checkFit} = await import('../../tests/production_fit_check.mjs');
  let reducedBrowser;
  try {
    if (name === 'firefox') {
      reducedBrowser = await launchStableBrowser(name,{reducedMotion:true});
      assert.equal(reducedBrowser.version(),browser.version());
    }
    return await checkFit(browser,base,{reducedBrowser});
  } finally {await reducedBrowser?.close();}
}

function maxUpdatesPerSecond(rows) {
  let start = 0;
  let maximum = 0;
  for (let end=0;end<rows.length;end++) {
    while (rows[end].timeMs-rows[start].timeMs >= 1000) start++;
    maximum = Math.max(maximum,end-start+1);
  }
  return maximum;
}

export function evaluateUiTiming({panel,quality,selection,resources,device,overlay,steady,replay}) {
  assert.equal(panel.length,6);
  assert.deepEqual(panel.map(row => row.open),[true,false,true,false,true,false]);
  assert.ok(panel.every(row => Number.isFinite(row.semanticMs) && row.semanticMs >= 0 &&
    Number.isFinite(row.frameMs) && row.frameMs >= row.semanticMs));
  for (const rows of [quality,selection,resources,device,overlay.quality,overlay.device,overlay.resources,replay]) {
    assert.ok(rows.every((row,index) => Number.isFinite(row.timeMs) && row.timeMs >= 0 &&
      typeof row.text === 'string' && (index === 0 || rows[index-1].timeMs < row.timeMs)));
  }
  assert.ok(new Set(quality.map(row => row.text)).size >= 3,'Changing the close-view angle did not produce dynamic readouts');
  assert.ok(new Set(replay.map(row => row.text)).size >= 5,'A dense valid local replay did not exercise the retained-event readout');
  const peakFeedbackMs = Math.max(...panel.map(row => row.frameMs));
  const peakQualityUpdates = maxUpdatesPerSecond(quality);
  const peakSelectionUpdates = maxUpdatesPerSecond(selection);
  const peakReplayUpdates = maxUpdatesPerSecond(replay);
  const repeatPrecision = quality.some((row,index) => index && row.text === quality[index-1].text);
  const repeatEvent = replay.some((row,index) => index && row.text === replay[index-1].text);
  const repeatedField = [quality,selection,resources,device,overlay.quality,overlay.device,overlay.resources]
    .some(rows=>rows.some(row=>row.unchanged));
  const errors = [];
  if (peakFeedbackMs > 100) errors.push('panel-feedback-100ms');
  if ([peakQualityUpdates,peakSelectionUpdates,peakReplayUpdates].some(value=>value>10)) errors.push('readout-cadence-10hz');
  if (repeatPrecision || repeatEvent || repeatedField || steady.length) errors.push('unchanged-precision-rewritten');
  if (!overlay.cameraUnchanged || overlay.quality.length || overlay.device.length || !overlay.resources.length)
    errors.push('resource-only-change-not-isolated');
  return {status:errors.length?'fail':'pass',errors,peakFeedbackMs,peakQualityUpdates,peakSelectionUpdates,peakReplayUpdates};
}

export async function observeReplayCadence(page) {
  const panel = page.locator('[data-wb-replay]');
  const snapshot = await page.evaluate(() => {
    const tile = window.tilepipe.tile;
    return {aoiId:tile.tile_id,crs:'EPSG:'+tile.crs.epsg,height:tile.height.min+5};
  });
  const events = Array.from({length:250},(_,sequence)=>({
    sourceId:'local-cadence-fixture',sequence,entityId:'cadence-fixture',
    timestamp:new Date(Date.UTC(2020,0,1)+20*sequence).toISOString(),
    payload:{x:5120,y:snapshot.height,z:5120,label:'Local replay cadence fixture'},
  }));
  await page.getByRole('checkbox',{name:'Replay marker',exact:true}).check();
  await panel.getByLabel('Import local replay').setInputFiles({name:'local-cadence-fixture.json',mimeType:'application/json',
    buffer:Buffer.from(JSON.stringify({version:1,aoiId:snapshot.aoiId,crs:snapshot.crs,verticalDatum:'NAVD88',units:'m',events}))});
  await panel.getByText('Local replay loaded',{exact:true}).waitFor();
  await panel.getByRole('button',{name:'Play',exact:true}).click();
  const rows = await panel.locator('[aria-label="Retained replay event"] time').evaluate(async node => {
    const observed = [];
    const start = performance.now();
    const watch = new MutationObserver(() => observed.push({timeMs:performance.now()-start,text:node.textContent}));
    watch.observe(node,{childList:true,characterData:true,subtree:true});
    await new Promise(resolve=>setTimeout(resolve,2800));
    watch.disconnect();
    return observed;
  });
  await panel.getByRole('button',{name:'Pause',exact:true}).click();
  return rows;
}

export async function observeUiTiming(page,base) {
  const address = new URL('?aoi=anza_borrego_01&profile=mobile_ar',base);
  await page.goto(address.href,{waitUntil:'domcontentloaded'});
  const canvas = page.locator('canvas#view');
  const layers = page.getByRole('button',{name:'Show features',exact:true});
  const shell = page.locator('#workbench');
  const details = page.getByRole('complementary',{name:'Features'});
  await page.waitForFunction(() => {
    const viewer = window.tilepipe;
    const current = viewer?.workbench?.getState();
    return current?.contextRequest.status === 'ready' && current.renderedContext?.coverage === 'settled' &&
      viewer.frameSurface?.id === current.renderedContext.activeSurfaceId;
  },null,{timeout:30000});
  if (await shell.getAttribute('data-detail-visible') === 'true') {
    await page.getByRole('button',{name:'Hide features',exact:true}).click();
  }
  for (let attempt=0;attempt<6;attempt++) {
    const open = attempt%2 === 0;
    const control = open ? layers : page.getByRole('button',{name:'Hide features',exact:true});
    await control.evaluate((button,wantsOpen) => {
      const workbench = document.querySelector('#workbench');
      window.__layoutTiming = new Promise(resolve => {
        button.addEventListener('click',event => {
          if (!event.isTrusted) {resolve(null);return;}
          const start = performance.now();
          const observer = new MutationObserver(() => {
            if ((workbench.dataset.detailVisible==='true') !== wantsOpen) return;
            observer.disconnect();
            const semanticMs = performance.now()-start;
            requestAnimationFrame(() => {
              resolve({open:wantsOpen,semanticMs,frameMs:performance.now()-start});
            });
          });
          observer.observe(workbench,{attributes:true,attributeFilter:['data-detail-visible']});
        },{capture:true,once:true});
      });
    },open);
    await control.click();
    const trace = await page.evaluate(() => Promise.race([window.__layoutTiming,new Promise(resolve => setTimeout(()=>resolve(null),1500))]));
    assert.ok(trace,'The trusted panel action did not schedule presentation for open='+open);
    await shell.evaluate((root,record) => { (window.__panelTiming ??= []).push(record); },trace);
  }

  await layers.click();
  await page.getByRole('list',{name:'Selectable features'}).getByRole('button').first().click();
  await page.getByRole('button',{name:'Hide features',exact:true}).click();
  await page.getByRole('button',{name:/Quality ·/}).waitFor();
  await canvas.focus();
  const startTrace = () => page.evaluate(() => {
    window.__readoutTiming?.stop();
    const start = performance.now();
    const watch = node => {
      const rows = [];
      const signature = () => [node.textContent.trim(),node.firstElementChild?.className ?? ''].join('\n');
      let previous = signature();
      const observer = new MutationObserver(() => {
        const text = signature();
        rows.push({timeMs:performance.now()-start,text,unchanged:text===previous});
        previous = text;
      });
      observer.observe(node,{childList:true,characterData:true,subtree:true});
      return {rows,observer};
    };
    const channels = {quality:'.wb-status-cluster button',resources:'.wb-status-resources',
      device:'.wb-status-secondary',selection:'.wb-selection'};
    const monitors = Object.entries(channels).map(([id,selector])=>[id,watch(document.querySelector(selector))]);
    window.__readoutTiming = {rows:Object.fromEntries(monitors.map(([id,entry])=>[id,entry.rows])),
      stop:() => {for (const [,entry] of monitors) entry.observer.disconnect();}};
  });
  const finishTrace = () => page.evaluate(() => {
    const {rows,stop} = window.__readoutTiming;
    stop();
    return rows;
  });
  await startTrace();
  for (let i=0;i<40;i++) {
    await page.keyboard.press(i%14 < 7 ? '+' : '-');
    await page.waitForTimeout(30);
  }
  await page.waitForTimeout(350);
  const changed = await finishTrace();
  await startTrace();
  await page.waitForTimeout(1100);
  const quiet = await finishTrace();
  const panel = await page.evaluate(() => window.__panelTiming);
  await layers.click();
  await page.getByRole('button',{name:'Fit',exact:true}).click();
  // Isolate the later overlay action from the independently checked Fit animation.
  await page.waitForTimeout(400);
  const pose = () => page.evaluate(() => {
    const {camera,controls} = window.tilepipe;
    return [...camera.position.toArray(),...camera.quaternion.toArray(),...camera.projectionMatrix.elements,...controls.target.toArray()];
  });
  const beforeOverlay = await pose();
  await startTrace();
  const streams = page.getByRole('checkbox',{name:'Streams',exact:true});
  const activating = !await streams.isChecked();
  await streams.click();
  if (activating) assert.ok(await page.evaluate(() => window.tilepipe.layersReady),'Actual stream overlay did not load');
  await page.waitForTimeout(450);
  const overlay = await finishTrace();
  const afterOverlay = await pose();
  const cameraUnchanged = beforeOverlay.every((value,i) => Math.abs(afterOverlay[i]-value) < 1e-9);
  const replay = await observeReplayCadence(page);
  const trace = {scope:'Trusted panel and camera controls, selected static feature and dense valid local replay fixture',
    viewport:await page.evaluate(() => ({width:innerWidth,height:innerHeight,dpr:devicePixelRatio})),
    panel,...changed,replay,overlay:{...overlay,cameraUnchanged},steady:Object.values(quiet).flat().sort((a,b)=>a.timeMs-b.timeMs)};
  return {...trace,...evaluateUiTiming(trace)};
}
