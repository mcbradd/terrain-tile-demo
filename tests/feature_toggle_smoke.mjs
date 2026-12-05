import {chromium} from 'playwright';
import assert from 'node:assert/strict';
const browser=await chromium.launch({args:['--enable-unsafe-swiftshader']});
try {
 for(const [width,height] of [[1440,900],[1366,850],[1200,768],[1024,768],[390,844],[320,568],[844,390]]) {
  const page=await browser.newPage({viewport:{width,height}});
  await page.goto((process.argv[2]??'http://127.0.0.1:8894/')+'?tour=0');
  const toggle=page.locator('[data-feature-toggle]');
  await toggle.waitFor({state:'attached',timeout:60000});
  const panel=page.getByRole('complementary',{name:'Features'});
  assert.equal(await panel.getByRole('button',{name:'Close',exact:true}).count(),0);
  if(height<480) await page.locator('.wb-help > summary').click();
  if(await panel.isVisible()) await toggle.click();
  assert.equal(await toggle.textContent(),'Show features');
  assert.equal(await toggle.evaluate(e=>e===e.parentElement.lastElementChild),true);
  assert.equal(await page.locator('.wb-context').evaluate(e=>e.scrollWidth<=e.clientWidth),true);
  await toggle.click();
  assert.equal(await panel.isVisible(),true);
  assert.equal(await toggle.textContent(),'Hide features');
  assert.equal(await toggle.getAttribute('aria-expanded'),'true');
  if(height<480) await page.getByRole('button',{name:'Back',exact:true}).click();
  else await toggle.click();
  await panel.waitFor({state:'hidden'});
  assert.equal(await panel.isVisible(),false);
  assert.equal(await toggle.textContent(),'Show features');
  if(width===1440) await page.screenshot({path:'build/feature-toggle-desktop.png'});
  console.log(`PASS ${width}x${height}: toggle labels, open/close, rightmost, no Close button`);
  await page.close();
 }
} finally {await browser.close();}
