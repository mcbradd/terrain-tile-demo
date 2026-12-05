import assert from 'node:assert/strict';
import {pathToFileURL} from 'node:url';

function near(a,b,tolerance=1e-7) {
  return a.length === b.length && a.every((value,index) => Math.abs(value-b[index]) < tolerance);
}

async function open(browser,build,{viewport={width:1140,height:720},reducedMotion='no-preference'}={}) {
  const page = await browser.newPage({viewport,reducedMotion});
  const url = new URL(build);
  url.search = '?aoi=anza_borrego_01&profile=mobile_ar';
  await page.goto(url.href);
  await page.waitForFunction(() => {
    const state = window.tilepipe?.workbench?.getState();
    return state?.contextRequest.status === 'ready' && state.renderedContext.coverage === 'settled';
  });
  assert.equal(await page.evaluate(() => matchMedia('(prefers-reduced-motion: reduce)').matches),
    reducedMotion === 'reduce','browser exposes the requested native motion preference');
  // Record actual live camera coordinates and CSS-pixel bounds, independent of a reported tween state.
  await page.evaluate(() => {
    window.fitPose = () => {
      const {camera,controls} = tilepipe;
      return [...camera.position.toArray(),...controls.target.toArray(),
        camera.view?.offsetX ?? 0,camera.view?.offsetY ?? 0];
    };
  });
  return page;
}

async function displace(page) {
  const canvas = page.locator('canvas#view');
  await canvas.focus();
  await canvas.press('Shift+ArrowRight');
  await canvas.press('Shift+ArrowRight');
  await canvas.press('+');
}

async function clickFit(page,name='Fit',repeat=false) {
  const button = page.getByRole('button',{name,exact:true});
  await button.evaluate((node,repeat) => {
    const camera = tilepipe.camera;
    const setViewOffset = camera.setViewOffset;
    let index = 0;
    function begin(event) {
      const start = performance.now();
      const samples = [{ms:0,pose:window.fitPose()}];
      const trial = {trusted:event.isTrusted,index:++index,samples,done:false};
      window.fitTrial = trial;
      function record(...args) {
        setViewOffset.apply(camera,args);
        // Read after the same turn finishes setting projection, position and orbit target.
        queueMicrotask(() => {
          const pose = window.fitPose();
          samples.push({ms:performance.now()-start,pose});
          if (repeat && index === 1 && pose.some((value,i) => Math.abs(value-samples[0].pose[i]) > 0.003)) {
            camera.setViewOffset = setViewOffset;
            // Start the second action after the first genuine in-flight pose write.
            // Waiting on cross-process pointer actionability can let the first fit finish.
            node.click();
          }
        });
      }
      camera.setViewOffset = record;
      setTimeout(() => {
        if (camera.setViewOffset === record) delete camera.setViewOffset;
        trial.done = true;
      },440);
      if (!repeat || index === 2) node.removeEventListener('click',begin,true);
    }
    node.addEventListener('click',begin,true);
  },repeat);
  await button.click();
}

async function finish(page,repeat=false) {
  await page.waitForFunction(index => window.fitTrial?.index === index && window.fitTrial.done,repeat ? 2 : 1);
  const {trusted,samples} = await page.evaluate(() => window.fitTrial);
  assert.equal(trusted,!repeat,'Fit dispatch has the expected input provenance');
  const end = samples.at(-1).pose;
  assert.ok(near(end,await page.evaluate(() => window.fitPose())),'last camera write matches the presented fit');
  assert.ok(!near(samples[0].pose,end,0.01),'Fit moves the displaced camera');
  const settled = samples.find(({pose}) => near(pose,end));
  const movingFrames = samples.filter(({pose}) => !near(pose,end) && !near(pose,samples[0].pose)).length;
  return {start:samples[0].pose,end,durationMs:settled.ms,movingFrames};
}

async function projectedBounds(page,withSheet) {
  return page.evaluate(withSheet => {
    const {camera,tile,exaggeration} = tilepipe;
    const canvas = document.querySelector('canvas#view').getBoundingClientRect();
    const sheet = document.querySelector('#workbench-detail').getBoundingClientRect();
    const radius = tile.extent_m/(2*tile.table.scale);
    const height = Math.min(1.2,(tile.height.max-tile.height.min)*exaggeration/tile.table.scale);
    const bottom = withSheet ? Math.min(sheet.top,canvas.bottom) : canvas.bottom;
    camera.updateMatrixWorld();
    return [-radius,radius].flatMap(x => [-radius,radius].flatMap(z => [0.01,height+0.01].map(y => {
      const point = camera.position.clone().set(x,y,z).project(camera);
      const px = canvas.left+(point.x+1)*canvas.width/2;
      const py = canvas.top+(1-point.y)*canvas.height/2;
      return {x:px,y:py,inside:point.z > -1 && point.z < 1 &&
        px >= canvas.left+23.99 && px <= canvas.right-23.99 &&
        py >= canvas.top+23.99 && py <= bottom-23.99};
    })));
  },withSheet);
}

async function check(browser,build,options,name,withSheet=false) {
  const page = await open(browser,build,options);
  try {
    if (withSheet) await page.getByRole('button',{name:'Show features',exact:true}).click();
    const authoredStart = await page.evaluate(() => window.fitPose());
    await page.waitForTimeout(350);
    assert.ok(near(await page.evaluate(() => window.fitPose()),authoredStart),'settled startup has no fit motion');
    await displace(page);
    await clickFit(page,name);
    const result = await finish(page);
    const projected = await projectedBounds(page,withSheet);
    assert.ok(projected.every(({inside}) => inside),'projected terrain inside fit area: '+JSON.stringify(projected));
    return result;
  } finally {
    await page.context().close();
  }
}

async function startFitInFlight(page,end) {
  await displace(page);
  const displaced = await page.evaluate(() => window.fitPose());
  await clickFit(page);
  await page.waitForFunction(start => window.fitPose().some((value,index) => Math.abs(value-start[index]) > 0.003),displaced);
  assert.ok(!near(await page.evaluate(() => window.fitPose()),end,0.001),'interrupt the moving camera before it settles');
}

async function interruption(browser,base,action,end) {
  const page = await open(browser,base);
  try {
    await startFitInFlight(page,end);
    await action(page);
    const stopped = await page.evaluate(() => window.fitPose());
    await page.waitForFunction(() => window.fitTrial?.done);
    assert.ok(near(await page.evaluate(() => window.fitPose()),stopped),'camera motion resumes after interruption');
  } finally {
    await page.context().close();
  }
}

async function repeatFit(browser,base,end) {
  const page = await open(browser,base);
  try {
    await displace(page);
    await clickFit(page,'Fit',true);
    const result = await finish(page,true);
    assert.ok(!near(result.start,end,0.001),'repeat Fit begins before the previous one finishes');
    assert.ok(result.durationMs >= 250 && result.durationMs <= 350,JSON.stringify(result));
    assert.ok(near(result.end.slice(3,6),end.slice(3,6)),'repeat Fit retains the fitted terrain target');
    assert.ok((await projectedBounds(page,false)).every(({inside}) => inside));
    return result;
  } finally {
    await page.context().close();
  }
}

export async function checkFit(browser,base,{baseline,reducedBrowser=browser}={}) {
  const animated = await check(browser,base,{},'Fit');
  assert.ok(animated.durationMs >= 250 && animated.durationMs <= 350, JSON.stringify(animated));
  assert.ok(animated.movingFrames >= 2, JSON.stringify(animated));
  const reduced = await check(reducedBrowser,base,{reducedMotion:'reduce'},'Fit');
  assert.equal(reduced.movingFrames,0);
  assert.ok(near(animated.start,reduced.start) && near(animated.end,reduced.end),'reduced motion preserves the exact camera fit');
  const before = baseline && await check(browser,baseline,{},'Fit');
  if (before) {
    assert.equal(before.movingFrames,0);
    assert.ok(near(animated.end,before.end),'camera fit destination matches the previous build');
  }
  const sheet = await check(browser,base,{viewport:{width:390,height:844}},'Fit visible area',true);
  assert.ok(sheet.durationMs >= 250 && sheet.durationMs <= 350,JSON.stringify(sheet));
  assert.notEqual(sheet.end[7],0);
  const repeated = await repeatFit(browser,base,animated.end);
  await interruption(browser,base,page => page.locator('canvas#view').press('Shift+ArrowLeft'),animated.end);
  await interruption(browser,base,page => page.getByRole('radio',{name:'Top',exact:true}).check(),animated.end);
  await interruption(browser,base,async page => {
    await page.setViewportSize({width:1000,height:700});
    // Let the synchronous layout fit and ResizeObserver run in consecutive display frames.
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.ok((await projectedBounds(page,false)).every(({inside}) => inside),'resized viewport fits immediately');
  },animated.end);
  await interruption(browser,base,page => page.getByRole('navigation',{name:'Workbench'}).getByRole('button',{name:'Assets',exact:true}).click(),animated.end);
  await interruption(browser,base,page => page.getByLabel('Place',{exact:true}).selectOption('st_helens_01'),animated.end);
  const supportsLivePreference = browser === reducedBrowser;
  if (supportsLivePreference) {
    await interruption(browser,base,async page => {
      await page.emulateMedia({reducedMotion:'reduce'});
      assert.equal(await page.evaluate(() => matchMedia('(prefers-reduced-motion: reduce)').matches),true);
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    },animated.end);
  }
  await interruption(browser,base,page => page.evaluate(() => tilepipe.workbench.destroy()),animated.end);
  return {before,animated,reduced,sheet,repeated,
    interruptions:['keyboard','orientation','resize','route','place','destroy',
      ...(supportsLivePreference ? ['motion preference'] : [])],
    livePreferenceChange:supportsLivePreference ? 'verified' : 'unavailable in Firefox BiDi'};
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const {launchBrowser} = await import('./verification_browser.mjs');
  const name = process.env.EXPERIENCE_BROWSER ?? 'chromium';
  const browser = await launchBrowser(name,{software:true});
  if (!browser) throw new Error('Required browser unavailable: ' + name);
  let reducedBrowser;
  try {
    if (name === 'firefox' && process.env.EXPERIENCE_STABLE === '1') {
      const {launchStableBrowser} = await import('../tools/release/stable_browser.mjs');
      reducedBrowser = await launchStableBrowser(name,{reducedMotion:true});
    }
    console.log(JSON.stringify(await checkFit(browser,process.argv[2],{baseline:process.argv[3],reducedBrowser}),null,2));
  } finally {
    await reducedBrowser?.close();
    await browser.close();
  }
}
