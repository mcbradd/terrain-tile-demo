import assert from 'node:assert/strict';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {build} from 'esbuild';
import {launchBrowser} from './verification_browser.mjs';

test('replay schedules after publication and disposal cannot restart a pending clock', async t => {
  const browser = await launchBrowser('chromium');
  assert.ok(browser,'Browser required for replay DOM timing');
  t.after(() => browser.close());
  const page = await browser.newPage();
  const entry = fileURLToPath(new URL('../viewer/src/ui/scene/replay-panel.js',import.meta.url));
  const bundle = await build({entryPoints:[entry],bundle:true,format:'iife',globalName:'ReplayFixture',write:false});
  await page.addScriptTag({content:bundle.outputFiles[0].text});
  const observed = await page.evaluate(() => {
    let ms = 0;
    let sequence = 0;
    const scheduled = new Map();
    Object.defineProperty(performance,'now',{value:()=>ms});
    window.setTimeout = (callback,delay) => {
      scheduled.set(++sequence,{callback,at:ms+delay});
      return sequence;
    };
    window.clearTimeout = id => scheduled.delete(id);

    function fixture() {
      let dispose = false;
      const events = [];
      const panel = ReplayFixture.createReplayPanel(({clock})=>{
        ms += 35; // Simulate a subscriber that spends time publishing the UI.
        if (clock.playing) events.push({clock:clock.timeMs,published:ms});
        if (dispose) panel.dispose();
      });
      const scope = {aoiId:'test',crs:'EPSG:32611',verticalDatum:'NAVD88'};
      panel.updateContext(scope,{...scope,events:[{timeMs:0,sequence:0,sourceId:'test',entityId:'test',payload:{label:'Test track'}}]});
      const play = panel.element.querySelector('button');
      return {panel,events,play,disposeDuringPublication(){dispose=true;}};
    }

    function tick() {
      const [id,{callback,at}] = [...scheduled][0];
      scheduled.delete(id);
      ms = at;
      callback();
    }

    const normal = fixture();
    normal.play.click();
    tick();
    const elapsed = normal.events[1].clock-normal.events[0].clock;
    const publicationGap = normal.events[1].published-normal.events[0].published;
    normal.play.click();
    const paused = scheduled.size;
    normal.play.click();
    normal.disposeDuringPublication();
    tick();
    const disposedInTick = scheduled.size;
    const immediate = fixture();
    immediate.disposeDuringPublication();
    immediate.play.click();
    return {elapsed,publicationGap,paused,disposedInTick,disposedWhileStarting:scheduled.size};
  });
  assert.deepEqual(observed,{elapsed:135,publicationGap:135,paused:0,disposedInTick:0,disposedWhileStarting:0});
});
