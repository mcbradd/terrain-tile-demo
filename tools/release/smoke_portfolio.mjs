import assert from 'node:assert/strict';
import {chromium} from 'playwright';

const base = new URL(process.argv[2]);
async function checkQuickGuide(page, mobile) {
  const guide = page.locator('#wb-guide-panel');
  const activate = control => mobile ? control.tap() : control.click();
  const entry = page.getByRole('button',{name:'Quick guide',exact:true});
  await guide.waitFor({state:'hidden',timeout:10000});
  await activate(entry);
  const first = guide.getByText('Step 1 of 6',{exact:true});
  await first.waitFor({timeout:10000});
  const heading = await guide.getByRole('heading',{level:3}).innerText();
  await page.clock.fastForward(20000);
  assert.ok(await first.isVisible(),'Quick guide advanced without input');
  assert.equal(await guide.getByRole('heading',{level:3}).innerText(),heading);
  assert.ok(await guide.getByRole('button',{name:'Back',exact:true}).isDisabled());

  await activate(guide.getByRole('button',{name:'Next',exact:true}));
  await guide.getByText('Step 2 of 6',{exact:true}).waitFor({timeout:10000});
  assert.notEqual(await guide.getByRole('heading',{level:3}).innerText(),heading);
  await activate(guide.getByRole('button',{name:'Next',exact:true}));
  await guide.getByText('Step 3 of 6',{exact:true}).waitFor();
  assert.doesNotMatch(await guide.innerText(), /generator/i);
  await activate(guide.getByRole('button',{name:'Browse assets',exact:true}));
  const search = page.getByRole('searchbox',{name:'Search assets'});
  await search.waitFor();
  const catalog = await page.request.get(new URL('data/entities/library.json',base).href).then(r => r.json());
  const inspect = page.getByRole('button',{name:/^Inspect /});
  await inspect.first().waitFor();
  assert.equal(await inspect.count(),catalog.entities.length,'Guide must offer the full asset library');
  assert.equal(await page.getByRole('tab',{name:'Material',exact:true}).count(),0,'Guide must not choose a model');
  await activate(inspect.last());
  await page.getByRole('tab',{name:'Material',exact:true}).waitFor();
  if (mobile) await activate(guide.getByRole('button',{name:'Continue tour',exact:true}));
  await activate(guide.getByRole('button',{name:'Next',exact:true}));
  await activate(guide.getByRole('button',{name:'Next',exact:true}));
  await activate(guide.getByRole('button',{name:'Browse asset validation',exact:true}));
  await search.waitFor();
  await page.clock.fastForward(1000);
  assert.ok(await search.isVisible(),'Validation must remain in the catalog after a prior selection');
  assert.equal(await inspect.count(),catalog.entities.length);
  if (mobile) await activate(guide.getByRole('button',{name:'Continue tour',exact:true}));
  for (let i=0;i<4;i++) await activate(guide.getByRole('button',{name:'Back',exact:true}));
  await first.waitFor({timeout:10000});
  await activate(guide.getByRole('button',{name:'Exit guide',exact:true}));
  await guide.waitFor({state:'hidden',timeout:10000});
  assert.ok(await entry.evaluate(node => document.activeElement === node),'Guide exit did not return focus');
  await activate(entry);
  await first.waitFor({timeout:10000});
  await page.keyboard.press('Escape');
  await guide.waitFor({state:'hidden',timeout:10000});
}

const browser = await chromium.launch({channel:'chrome',args:['--use-gl=angle','--use-angle=d3d11-warp']});
try {
  for (const viewport of [{width:1440,height:900},{width:390,height:844}]) {
    const mobile = viewport.width < 500;
    const page = await browser.newPage({viewport,hasTouch:mobile});
    const errors = [];
    page.on('pageerror',error => errors.push(error.message));
    page.setDefaultTimeout(60000);
    await page.clock.install();
    await page.goto(base.href);
    const waitForPlace = aoi => page.waitForFunction(expected => {
      const app = window.tilepipe;
      const state = app?.workbench?.getState();
      return state?.contextRequest.status === 'ready' && state.renderedContext?.coverage === 'settled' &&
        state.renderedContext.aoi === expected && state.renderedContext.activeSurfaceId === app.frameSurface?.id;
    },aoi,{timeout:45000});
    await waitForPlace('anza_borrego_01');
    await page.keyboard.press('Shift');
    await checkQuickGuide(page,mobile);
    assert.equal(await page.getByRole('combobox',{name:'Place',exact:true}).inputValue(),'anza_borrego_01');
    await page.getByRole('combobox',{name:'Place',exact:true}).selectOption('st_helens_01');
    await waitForPlace('st_helens_01');
    await page.keyboard.press('Shift');
    await page.getByRole('button',{name:'Assets',exact:true}).click();
    // The guide test deliberately inspected a model; ordinary Assets navigation retains that choice.
    await page.getByRole('button',{name:'Back to assets',exact:true}).click();
    await page.getByRole('button',{name:/^Inspect /}).filter({visible:true}).first().waitFor({timeout:10000});
    await page.getByRole('button',{name:'Evidence',exact:true}).click();
    await page.getByRole('heading',{name:'Evidence',exact:true}).waitFor();
    assert.equal(await page.getByRole('link',{name:/walkthrough|transcript/i}).count(),0);
    assert.equal(await page.getByRole('heading',{name:'Release status',exact:true}).count(),0);
    await page.getByRole('heading',{name:'Perforce workflow',exact:true}).waitFor();
    assert.equal(await page.getByText('No matching evidence records',{exact:true}).count(),0);
    await page.goto(new URL('report/#perforce-workflow',base).href);
    await waitForPlace('anza_borrego_01');
    await page.waitForFunction(() => {
      const heading = document.querySelector('#perforce-workflow h2');
      const top = heading?.getBoundingClientRect().top;
      return location.hash === '#perforce-workflow' && heading === document.activeElement &&
        top >= 0 && top < innerHeight * .5;
    },null,{timeout:10000});
    assert.deepEqual(errors,[]);
    await page.close();
    console.log(JSON.stringify({viewport,mobile,checks:['manual guide stayed on step until input','guide opened the complete catalog without a preferred asset','validation returned to the catalog after inspection','guide advanced, went back, and exited','both places settled','assets opened','evidence opened','Perforce deep link landed at focused workflow','no video link or browser errors']}));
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

