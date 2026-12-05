import {chromium} from 'playwright';
import assert from 'node:assert/strict';
const browser=await chromium.launch({headless:true});
const base=process.argv[2] || 'http://localhost:8769/';
for(const [name,width,height] of [['desktop',1440,1000],['phone',390,844]]) {
 const page=await browser.newPage({viewport:{width,height}});
 await page.goto(base);
 await page.locator('.wb-layer-help-button').first().waitFor({state:'attached'});
 if(!await page.locator('.wb-layer-list').first().isVisible()) await page.getByRole('button',{name:'Show features',exact:true}).click();
 const buttons=page.locator('.wb-layer-help-button');
 assert.equal(await buttons.count(),7);
 for(let i=0;i<7;i++) {
  const b=buttons.nth(i), row=page.locator('.wb-layer-help-row').nth(i), input=row.locator('input');
  const checked=await input.isChecked();
  const geometry=await row.evaluate(r=>{
   const h=r.querySelector('button').getBoundingClientRect(), c=r.querySelector('input').getBoundingClientRect();
   return {height:h.height,width:h.width,checkbox:c.height,offset:h.y+h.height/2-c.y-c.height/2,left:h.right<c.left};
  });
  assert.deepEqual(geometry,{height:18,width:18,checkbox:18,offset:0,left:true});
  await b.click();
  assert.equal(await b.getAttribute('aria-expanded'),'true');
  await page.waitForFunction(e=>getComputedStyle(e).backgroundColor===getComputedStyle(e).borderTopColor && getComputedStyle(e).backgroundColor!=='rgba(0, 0, 0, 0)',await b.elementHandle());
  assert.equal(await input.isChecked(),checked);
  assert.match(await row.innerText(),/Relevant Skill:/);
  const rect=await row.locator('.wb-layer-help-copy').boundingBox();
  assert.ok(rect.x>=0 && rect.x+rect.width<=width);
  await b.press('Escape');
  assert.equal(await b.getAttribute('aria-expanded'),'false');
 }
 await buttons.first().press('Enter');
 await page.screenshot({path:`build/layer-help-${name}.png`});
 assert.equal(await buttons.first().getAttribute('aria-expanded'),'true');
 await buttons.first().press('Space');
 assert.equal(await buttons.first().getAttribute('aria-expanded'),'false');
 console.log(`${name}: seven explanations, independent toggles, keyboard, Escape and bounds PASS`);
 await page.close();
}
await browser.close();

