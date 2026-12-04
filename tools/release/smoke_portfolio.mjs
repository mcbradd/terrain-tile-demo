import assert from 'node:assert/strict';
import {chromium} from 'playwright';

const base = new URL(process.argv[2]);
const browser = await chromium.launch({channel:'chrome',args:['--use-gl=angle','--use-angle=d3d11-warp']});
try {
  for (const viewport of [{width:1440,height:900},{width:390,height:844}]) {
    const mobile = viewport.width < 500;
    const page = await browser.newPage({viewport,hasTouch:mobile});
    const errors = [];
    page.on('pageerror',error => errors.push(error.message));
    await page.goto(base.href);
    const waitForPlace = aoi => page.waitForFunction(expected => {
      const app = window.tilepipe;
      const state = app?.workbench?.getState();
      return state?.contextRequest.status === 'ready' && state.renderedContext?.coverage === 'settled' &&
        state.renderedContext.aoi === expected && state.renderedContext.activeSurfaceId === app.frameSurface?.id;
    },aoi,{timeout:45000});
    await waitForPlace('anza_borrego_01');
    assert.equal(await page.getByRole('combobox',{name:'Place',exact:true}).inputValue(),'anza_borrego_01');
    await page.getByRole('combobox',{name:'Place',exact:true}).selectOption('st_helens_01');
    await waitForPlace('st_helens_01');
    await page.getByRole('button',{name:'Assets',exact:true}).click();
    await page.getByRole('button',{name:/generator/i}).filter({visible:true}).first().waitFor({timeout:10000});
    await page.getByRole('button',{name:'Evidence',exact:true}).click();
    await page.getByRole('heading',{name:'Evidence',exact:true}).waitFor();
    assert.equal(await page.getByRole('link',{name:/walkthrough|transcript/i}).count(),0);
    assert.deepEqual(errors,[]);
    await page.close();
    console.log(JSON.stringify({viewport,mobile,checks:['both places settled','assets opened','evidence opened','no video link or browser errors']}));
  }
  for (const path of ['library/catalog.html','report/technical-anza_borrego_01.html','report/technical-st_helens_01.html']) {
    assert.equal((await fetch(new URL(path,base))).status,200,path);
  }
  for (const path of ['walkthrough/','media/walkthrough.mp4']) {
    assert.equal((await fetch(new URL(path,base))).status,404,path);
  }
} finally {
  await browser.close();
}

