import assert from 'node:assert/strict';
import {mkdir} from 'node:fs/promises';
import {launchBrowser} from './verification_browser.mjs';

const base = new URL(process.argv[2] ?? 'http://127.0.0.1:8317/');
const output = process.argv[3] ?? 'build/intro-proof';
await mkdir(output,{recursive:true});
const browser = await launchBrowser('chromium',{software:true});
assert.ok(browser,'Chromium required');
try {
  const page = await browser.newPage({viewport:{width:1366,height:900},reducedMotion:'no-preference'});
  const errors = [];
  page.on('pageerror',error => errors.push(error.message));
  page.on('console',message => { if (message.type() === 'error') errors.push(message.text()); });
  await page.addInitScript(() => {
    window.introSamples = [];
    function sample() {
      const v = window.tilepipe;
      if (v?.intro?.location) {
        const offset = v.camera.position.clone().sub(v.controls.target);
        window.introSamples.push({...v.intro,now:performance.now(),azimuth:Math.atan2(offset.x,offset.z),
          alphaMinor:v.terrainUniforms.u_alphaMinor.value});
        if (window.introSamples.length > 3000) window.introSamples.shift();
      }
      requestAnimationFrame(sample);
    }
    requestAnimationFrame(sample);
  });
  await page.goto(base.href);
  await page.waitForFunction(() => window.tilepipe?.intro?.rise > 0 && window.tilepipe.intro.rise < 1);
  await page.screenshot({path:`${output}/desktop-rise.png`});
  await page.waitForFunction(() => {
    const v = window.tilepipe;
    return v?.coverage === 'settled' && v.intro.entities.length && v.intro.entities.every(alpha => alpha === 1);
  });
  await page.screenshot({path:`${output}/desktop-settled.png`});
  const samples = await page.evaluate(() => window.introSamples);
  assert.ok(samples.some(s => s.rise < .25),'starts near flat');
  // Software rendering can skip the short interval before the second fade starts.
  // Compare progress in observed frames instead of requiring a frame in that interval.
  assert.ok(samples.some(s => s.contours > s.grid),'contours lead grid during the reveal');
  assert.ok(samples.every(s => s.contours >= s.grid && s.grid >= s.streams),'feature order stays consistent');
  assert.ok(samples.some(s => s.entities[0] > 0 && s.entities.at(-1) < s.entities[0]),'entities fade in sequence');
  const readOrbit = () => page.evaluate(() => {
    const v = window.tilepipe, offset = v.camera.position.clone().sub(v.controls.target);
    return {angle:Math.atan2(offset.x,offset.z),elapsed:v.intro.elapsed};
  });
  const before = await readOrbit();
  await page.waitForTimeout(1200);
  const after = await readOrbit();
  const distance = Math.atan2(Math.sin(after.angle-before.angle),Math.cos(after.angle-before.angle));
  assert.ok(Math.abs(distance - (after.elapsed-before.elapsed)*Math.PI*2/60000) < .005,'one revolution per minute');
  await page.keyboard.press('Shift');
  const stopped = await readOrbit();
  await page.waitForTimeout(350);
  assert.ok(Math.abs((await readOrbit()).angle-stopped.angle) < .0001,'keyboard input stops rotation');
  const location = await page.evaluate(() => window.tilepipe.intro.location);
  const options = await page.getByLabel('Place',{exact:true}).locator('option').evaluateAll(nodes=>nodes.map(n=>n.value));
  await page.getByLabel('Place',{exact:true}).selectOption(options.find(value=>value !== location));
  await page.waitForFunction(previous => window.tilepipe.intro.location !== previous && window.tilepipe.intro.rise < 1,location);
  assert.equal(await page.evaluate(() => window.tilepipe.intro.rotating),true);
  await page.mouse.wheel(0,1);
  await page.waitForFunction(() => !window.tilepipe.intro.rotating);
  await page.emulateMedia({reducedMotion:'reduce'});
  await page.waitForFunction(() => window.tilepipe.intro.rise === 1);
  await page.setViewportSize({width:390,height:844});
  await page.screenshot({path:`${output}/mobile-reduced.png`});
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth),false);
  assert.deepEqual(errors,[]);
  console.log('Intro animation: rise, stagger, 1 rpm, input stop, location restart, reduced motion and mobile passed.');
} finally { await browser.close(); }
