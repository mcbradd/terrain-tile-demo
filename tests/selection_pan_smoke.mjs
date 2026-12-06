import assert from 'node:assert/strict';
import {chromium} from 'playwright';

const url = new URL(process.argv[2] ?? 'http://127.0.0.1:8894/');
url.search = '?profile=mobile_ar&tour=0';
const browser = await chromium.launch({args:['--enable-unsafe-swiftshader']});

async function open(options) {
  const page = await browser.newPage(options);
  await page.goto(url.href);
  await page.waitForFunction(() => window.tilepipe?.coverage === 'settled' &&
    window.tilepipe.workbench.getState().selectableItems.some(item => item.origin === 'public'),
    null,{timeout:60000});
  return page;
}

const select = page => page.evaluate(() => {
  const w = window.tilepipe.workbench;
  w.dispatch({type:'selection/change',item:w.getState().selectableItems.find(item => item.origin === 'public')});
});
const selected = page => page.evaluate(() => Boolean(window.tilepipe.workbench.getState().selectedItem));
const target = page => page.evaluate(() => window.tilepipe.controls.target.toArray());
const distance = (a,b) => Math.hypot(...a.map((n,i) => n-b[i]));

try {
  const page = await open({viewport:{width:1400,height:900},reducedMotion:'reduce'});
  await select(page);
  const start = await target(page);
  await page.mouse.move(475,430);
  await page.mouse.down({button:'right'});
  await page.mouse.up({button:'right'});
  assert.ok(await selected(page),'right click keeps selection');
  await page.mouse.down();
  await page.mouse.move(530,430,{steps:10});
  await page.mouse.up();
  assert.ok(await selected(page),'orbit keeps selection');
  await page.mouse.wheel(0,-100);
  assert.ok(await selected(page),'wheel zoom keeps selection');
  await page.mouse.down({button:'right'});
  await page.mouse.move(610,450,{steps:10});
  await page.mouse.up({button:'right'});
  assert.equal(await selected(page),false,'right drag clears selection');
  assert.ok(distance(start,await target(page)) > .01,'right drag pans the map');
  await select(page);
  const keyboardStart = await target(page);
  await page.locator('canvas').first().focus();
  await page.keyboard.press('Shift+ArrowLeft');
  assert.equal(await selected(page),false,'keyboard pan clears selection');
  assert.ok(distance(keyboardStart,await target(page)) > .001,'keyboard pans the map');
  await page.close();

  const touch = await open({viewport:{width:390,height:844},isMobile:true,hasTouch:true,reducedMotion:'reduce'});
  const cdp = await touch.context().newCDPSession(touch);
  const gesture = async (moves) => {
    for (const [index,points] of moves.entries()) {
      await cdp.send('Input.dispatchTouchEvent',{type:index ? 'touchMove' : 'touchStart',
        touchPoints:points.map((x,i) => ({id:i+1,x,y:355}))});
    }
    await cdp.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
  };
  await select(touch);
  await gesture([[165,225],[160,230],[155,235],[150,240],[145,245],[140,250]]);
  assert.ok(await selected(touch),'pinch zoom keeps selection');
  const touchStart = await target(touch);
  await gesture([[145,205],[153,213],[161,221],[169,229],[177,237],[185,245],[193,253]]);
  assert.equal(await selected(touch),false,'two-finger pan clears selection');
  assert.ok(distance(touchStart,await target(touch)) > .005,'two-finger drag pans the map');
  await select(touch);
  await touch.evaluate(() => {
    const label = [...document.querySelectorAll('label')].find(node => node.textContent.trim() === 'Pan');
    label.querySelector('input').click();
  });
  await gesture([[145],[153],[161],[169],[177],[185],[193]]);
  assert.equal(await selected(touch),false,'one-finger Pan mode clears selection');
  console.log('PASS mouse, keyboard and touch pans release selection; right click, orbit and zoom preserve it');
} finally {
  await browser.close();
}
