import assert from 'node:assert/strict';
import {mkdir, writeFile} from 'node:fs/promises';
import {chromium} from 'playwright';

// Capture the real studio, including its initial orbit, LOD, PBR maps and HDRI.
const base = new URL(process.argv[2]);
const output = process.argv[3] ?? 'assets/studio/previews';
await mkdir(output, {recursive:true});
const browser = await chromium.launch({channel:'chrome', args:['--use-gl=angle','--use-angle=d3d11-warp']});
try {
  const page = await browser.newPage({viewport:{width:1440,height:1000},deviceScaleFactor:2});
  const errors=[];
  page.on('pageerror', error=>errors.push(error.message));
  const catalog=await fetch(new URL('data/entities/library.json',base)).then(r=>r.json());
  await page.goto(new URL('library/',base).href);
  const manifest={};
  for(const row of catalog.entities) {
    const cards=page.locator('.wb-asset-card');
    // Catalog ordering is stable, with the same IDs used by the cards.
    const index=catalog.entities.indexOf(row);
    if (row.studio_thumbnail) {
      const image=cards.nth(index).locator('img');
      assert.ok((await image.getAttribute('src')).endsWith(row.studio_thumbnail));
      await image.evaluate(img=>img.decode());
      assert.ok(await image.evaluate(img=>img.naturalWidth>=1280));
    }
    await cards.nth(index).getByRole('button',{name:/^Inspect /}).click();
    const canvas=page.locator('.wb-studio-canvas');
    await page.waitForFunction(()=>{
      const c=document.querySelector('.wb-studio-canvas');
      return c?.dataset.lod==='0' && c?.dataset.lighting==='daylight';
    },null,{timeout:60000});
    assert.equal(await page.getByLabel('Background',{exact:true}).inputValue(),'tabletop');
    assert.equal(await page.getByLabel('Lighting',{exact:true}).inputValue(),'daylight');
    // 1280 x 960 output, with enough pixels for high-density cards and fallback stills.
    await canvas.evaluate(c=>{c.style.cssText='width:640px;height:480px;max-width:none;border:0;border-radius:0';});
    await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
    const file=`${row.id}.png`;
    const png=await canvas.screenshot({path:`${output}/${file}`,animations:'disabled'});
    manifest[row.id]={file,descriptor_sha256:row.content_sha256,width:png.readUInt32BE(16),height:png.readUInt32BE(20),background:'tabletop',lighting:'daylight'};
    console.log(row.id);
    await page.getByRole('button',{name:'Back to assets',exact:true}).click();
  }
  assert.deepEqual(errors,[]);
  await writeFile(`${output}/manifest.json`,JSON.stringify(manifest,null,2)+'\n');
} finally {await browser.close();}
