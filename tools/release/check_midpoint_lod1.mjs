// Verify the served LOD bytes against the source exports and render every LOD1.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile, mkdir} from 'node:fs/promises';
import {chromium} from 'playwright';
import validator from 'gltf-validator';

const base = new URL(process.argv[2]);
const output = process.argv[3];
if (output) await mkdir(output, {recursive:true});
const catalog = await fetch(new URL('data/entities/library.json',base)).then(r=>r.json());
const expected = new Map();
const originals = JSON.parse(await readFile(new URL('../../assets/tripo/exports.json',import.meta.url),'utf8')).exports;
for (const entry of catalog.entities) {
  const root = new URL(`../../assets/entities/${entry.id}/export/`, import.meta.url);
  const descriptor = JSON.parse(await readFile(new URL('entity.json',root),'utf8'));
  const served = await fetch(new URL(`data/entities/${entry.id}/entity.json`,base)).then(r=>r.json());
  const original = originals.find(row=>row.id===entry.id);
  const counts=[];
  for (const lod of descriptor.lods) {
    const response = await fetch(new URL(`data/entities/${entry.id}/${lod.file}`,base));
    assert.equal(response.status,200);
    const bytes=Buffer.from(await response.arrayBuffer());
    if (lod.n===1) {
      const validation=await validator.validateBytes(new Uint8Array(bytes));
      assert.equal(validation.issues.numErrors,0,`${entry.id} LOD1 glTF validation`);
    }
    let source = new URL(lod.file,root);
    if (original && lod.n===0) source=new URL(`../../assets/tripo/${original.file}`,import.meta.url);
    const derived=original?.derived_lods?.find(row=>row.n===lod.n);
    if (derived) source=new URL(`../../${derived.file}`,import.meta.url);
    const hash=createHash('sha256').update(await readFile(source)).digest('hex');
    assert.equal(createHash('sha256').update(bytes).digest('hex'),hash,`${entry.id} LOD${lod.n} deployed bytes`);
    assert.equal(served.lods[lod.n].sha256,hash);
    const jsonLength=bytes.readUInt32LE(12);
    const gltf=JSON.parse(bytes.subarray(20,20+jsonLength).toString());
    const triangles=gltf.meshes.flatMap(m=>m.primitives).reduce((sum,p)=>sum+gltf.accessors[p.indices].count/3,0);
    assert.equal(triangles,served.lods[lod.n].tris);
    assert.equal(triangles,entry.lods[lod.n].tris);
    counts.push(triangles);
  }
  const target=Math.floor((counts[0]+counts[2])/2);
  assert.equal(counts[1],target);
  expected.set(entry.id,counts[1]);
  console.log(JSON.stringify({id:entry.id,counts,bytes:'match'}));
}
assert.equal(expected.size,8);
const browser=await chromium.launch({channel:'chrome',args:['--use-gl=angle','--use-angle=d3d11-warp']});
try {
  const page=await browser.newPage({viewport:{width:1440,height:1000}});
  const errors=[];
  page.on('pageerror',error=>errors.push(error.message));
  await page.goto(new URL('library/',base).href);
  for (const [index,entry] of catalog.entities.entries()) {
    await page.locator('.wb-asset-card').nth(index).getByRole('button',{name:/^Inspect /}).click();
    await page.getByLabel('LOD',{exact:true}).selectOption('1');
    await page.waitForFunction(()=>document.querySelector('.wb-studio-canvas')?.dataset.lod==='1',null,{timeout:60000});
    await page.getByText(`${expected.get(entry.id)} triangles`,{exact:true}).first().waitFor();
    if (output) await page.locator('.wb-studio-canvas').screenshot({path:`${output}/${entry.id}.png`});
    await page.getByRole('button',{name:'Back to assets',exact:true}).click();
  }
  assert.deepEqual(errors,[]);
  console.log('All eight LOD1 models rendered without browser errors.');
} finally {await browser.close();}
