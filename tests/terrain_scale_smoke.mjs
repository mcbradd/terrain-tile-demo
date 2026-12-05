import assert from 'node:assert/strict';
import {chromium} from 'playwright';

const browser = await chromium.launch({channel:'chrome',args:['--use-gl=angle','--use-angle=d3d11-warp']});
try {
  for (const width of [1440,390]) {
    const page = await browser.newPage({viewport:{width,height:900}});
    const errors = [];
    page.on('pageerror',error => errors.push(error.message));
    await page.goto(process.argv[2]);
    const ready = () => page.waitForFunction(() => window.tilepipe?.workbench?.getState().contextRequest.status === 'ready' &&
      window.tilepipe.workbench.getState().renderedContext?.coverage === 'settled');
    await ready();
    const control = page.getByRole('combobox',{name:'Terrain vertical scale',exact:true});
    if (!await control.isVisible()) await page.getByRole('button',{name:'Show features',exact:true}).click();
    await control.waitFor({state:'visible'});
    assert.equal(await control.inputValue(),'1.5');
    assert.deepEqual(await control.locator('option').evaluateAll(options => options.map(option => option.value)),['1','1.5','2','3']);
    assert.ok(await control.evaluate(select => select.closest('label').previousElementSibling.querySelector('legend').textContent === 'Base map'));
    for (const value of ['1','3','2','1.5']) {
      await control.selectOption(value);
      await page.waitForFunction(expected => window.tilepipe.exaggeration === expected,Number(value));
    }
    const before = await page.locator('canvas').first().screenshot();
    await control.selectOption('3');
    await page.waitForTimeout(250);
    const after = await page.locator('canvas').first().screenshot();
    assert.ok(!before.equals(after),'Terrain rendering must change with vertical scale');
    await page.getByRole('combobox',{name:'Place',exact:true}).selectOption('st_helens_01');
    await ready();
    assert.equal(await control.inputValue(),'1.5');
    assert.equal(await page.evaluate(() => window.tilepipe.exaggeration),1.5);
    await control.selectOption('2');
    await page.waitForFunction(() => window.tilepipe.exaggeration === 2);
    await page.screenshot({path:`build/terrain-scale-${width}.png`});
    assert.deepEqual(errors,[]);
    await page.close();
    console.log(`PASS terrain scale placement, options, rendering, place reset, no errors at ${width}px`);
  }
} finally {
  await browser.close();
}
