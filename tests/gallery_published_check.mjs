import assert from 'node:assert/strict';
import {chromium} from 'playwright';
const base=process.argv[2];
if(!base)throw new Error('Published site URL required');
const browser=await chromium.launch();
try {
 const page=await browser.newPage({viewport:{width:390,height:844}}),errors=[],failed=[];
 page.on('pageerror',error=>errors.push(error.message));
 page.on('response',response=>{if(response.status()>=400)failed.push(response.url());});
 const response=await page.goto(new URL('gallery/',base).href);
 assert.equal(response.status(),200);await page.locator('.wb-context').waitFor();
 await page.getByRole('button',{name:'Show features',exact:true}).click();
 await page.getByRole('complementary',{name:'Features'}).waitFor();
 assert.deepEqual(errors,[]);assert.deepEqual(failed,[]);
 console.log('PASS published component gallery: module bundle, same-origin styles, responsive controls');
} finally {await browser.close();}
