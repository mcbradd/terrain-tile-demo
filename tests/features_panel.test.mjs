import assert from 'node:assert/strict';
import {readFile, mkdir} from 'node:fs/promises';
import {createServer} from 'node:http';
import {extname, resolve, relative} from 'node:path';
import {test} from 'node:test';
import {chromium} from 'playwright';

const source = resolve('viewer/src');
test('Features groups controls, preserves values, and closes accessibly on every layout', async t => {
  const server = createServer(async (req, res) => {
    const file = resolve(source, '.' + new URL(req.url, 'http://localhost').pathname);
    if (relative(source, file).startsWith('..')) return res.writeHead(404).end();
    try { res.setHeader('Content-Type', {'.js':'text/javascript','.css':'text/css','.html':'text/html'}[extname(file)] ?? 'text/plain'); res.end(await readFile(file)); }
    catch { res.writeHead(404).end(); }
  });
  await new Promise(r => server.listen(0,'127.0.0.1',r));
  t.after(() => new Promise(r => server.close(r)));
  const browser = await chromium.launch(); t.after(() => browser.close());
  await mkdir('build/features-inspection', {recursive:true});
  for (const [name,width,height,touch] of [['desktop',1440,900,false],['laptop',1366,850,false],['wide-minimum',1200,768,false],
    ['tablet',1024,768,true],['phone',390,844,true],['small-phone',320,568,true]]) {
    const page = await browser.newPage({viewport:{width,height},hasTouch:touch});
    await page.goto(`http://127.0.0.1:${server.address().port}/ui/gallery.html`);
    await page.locator('.wb-feature-list').waitFor({state:'attached'});
    const panel = page.getByRole('complementary',{name:'Features'});
    const toggle = page.locator('[data-feature-toggle]');
    const canvas = page.locator('canvas');
    await page.getByRole('button',{name:'Quality warning'}).waitFor();
    const canvasBefore = await canvas.boundingBox();
    assert.equal(await toggle.textContent(), await panel.isVisible() ? 'Hide features' : 'Show features');
    assert.equal(await panel.getByRole('button',{name:'Close',exact:true}).count(),0);
    assert.equal(await toggle.evaluate(e => e === e.parentElement.lastElementChild),true);
    if (await panel.isVisible()) await toggle.click();
    await page.getByRole('button',{name:'Show features',exact:true}).click();
    assert.equal(await toggle.getAttribute('aria-expanded'),'true');
    assert.deepEqual(await canvas.boundingBox(),canvasBefore);
    if (width >= 1200) {
      await page.getByRole('radio',{name:'Top',exact:true}).check({timeout:2000});
      await page.getByRole('radio',{name:'Perspective',exact:true}).check({timeout:2000});
    }
    await toggle.click();
    await panel.waitFor({state:'hidden'});
    assert.equal(await panel.isVisible(),false);
    assert.equal(await toggle.textContent(),'Show features');
    assert.equal(await toggle.getAttribute('aria-expanded'),'false');
    assert.deepEqual(await canvas.boundingBox(),canvasBefore);
    assert.equal(await page.locator('.wb-context').evaluate(e => e.scrollWidth <= e.clientWidth),true);
    await toggle.press('Enter');
    await page.keyboard.press('Escape');
    await panel.waitFor({state:'hidden'});
    assert.equal(await toggle.evaluate(e => e === document.activeElement),true);
    if (!await panel.isVisible()) await page.getByRole('button',{name:'Show features',exact:true}).click();
    const radar = page.getByRole('checkbox',{name:'Radar sweep',exact:true});
    const replay = page.getByRole('checkbox',{name:'Replay marker',exact:true});
    await radar.check();
    await replay.check();
    await page.locator('.wb-feature[data-feature="radar"] input[type="range"]').waitFor({state:'visible'});
    assert.equal(await page.locator('.wb-feature[data-feature="state"] [data-wb-replay]').count(),1);
    assert.equal(await page.locator('[data-wb-replay] summary').count(),0);
    await page.getByLabel('Radar sweep speed',{exact:true}).fill('-1.5');
    await radar.uncheck();
    assert.equal(await page.locator('#workbench-radar-controls').evaluate(e=>e.inert),true);
    await page.locator('#workbench-radar-controls').waitFor({state:'hidden'});
    await radar.check();
    assert.equal(await page.getByLabel('Radar sweep speed',{exact:true}).inputValue(),'-1.5');
    await replay.uncheck();
    await page.locator('#workbench-state-controls').waitFor({state:'hidden'});
    assert.equal(await replay.getAttribute('aria-expanded'),'false');
    assert.equal(await page.locator('.wb-shell').evaluate(e=>e.scrollWidth<=e.clientWidth),true);
    assert.ok((await radar.locator('..').boundingBox()).height>=44);
    await page.screenshot({path:`build/features-inspection/${name}.png`});
    await page.emulateMedia({reducedMotion:'reduce'});
    assert.equal(await page.locator('#workbench-radar-controls').evaluate(e=>getComputedStyle(e).transitionDuration),'0s');
    await page.close();
  }
});
