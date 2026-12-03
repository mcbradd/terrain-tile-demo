// Isolated browser component proof using the committed LOD0 and the real viewer loader.
// Run: node tests/verify_pbr_browser.mjs [--out <directory>]
import assert from 'node:assert/strict';
import {readFileSync, mkdirSync, writeFileSync} from 'node:fs';
import {createServer} from 'node:http';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {build} from 'esbuild';
import {chromium} from 'playwright';

const args = process.argv.slice(2);
if (args.length && (args.length !== 2 || args[0] !== '--out')) {
  throw new Error('Usage: node tests/verify_pbr_browser.mjs [--out <directory>]');
}
const root = fileURLToPath(new URL('../', import.meta.url));
const out = args[1] && resolve(args[1]);
const source = resolve(root,'assets/entities/ent_generator_portable_a/export');
const descriptor = JSON.parse(readFileSync(resolve(source,'entity.json'),'utf8'));
const lod = descriptor.lods[0];
const bundle = await build({
  write:false, bundle:true, stdin:{resolveDir:root,contents:`
import {Scene, PerspectiveCamera, WebGLRenderer, Mesh, Color} from 'three';
import {GLTFLoader} from 'three/addons/loaders/GLTFLoader.js';
import {loadPbrEntity, createEntityLighting, disposeEntityMaterial} from './viewer/src/entity_materials.js';
async function run() {
  const d=await (await fetch('/entity.json')).json();
  const bytes = new Uint8Array(await (await fetch('/generator.glb')).arrayBuffer());
  const renderer = new WebGLRenderer({canvas: document.querySelector('canvas'), preserveDrawingBuffer:true});
  renderer.setSize(320,320,false);
  const scene=new Scene(); scene.background=new Color(0x293138);
  scene.add(createEntityLighting());
  const camera=new PerspectiveCamera(29,1,.02,20);
  camera.position.set(1.65,1.4,1.8); camera.lookAt(0,.42,0);
  const mesh=await loadPbrEntity(new GLTFLoader(), bytes, d, d.lods[0], {scenePlacement:true});
  scene.add(new Mesh(mesh.geometry,mesh.material));
  function pixels() {
    renderer.render(scene,camera);
    const gl=renderer.getContext(); const data=new Uint8Array(320*320*4);
    gl.readPixels(0,0,320,320,gl.RGBA,gl.UNSIGNED_BYTE,data);
    return data;
  }
  const normal=pixels();
  const difference = (a,b) => a.reduce((size,v,i)=>size+(Math.abs(v-b[i])>3),0);
  const differences={};
  for (const key of ['map','normalMap','roughnessMap','metalnessMap']) {
    const saved=mesh.material[key]; mesh.material[key]=null; mesh.material.needsUpdate=true;
    differences[key]=difference(normal,pixels());
    mesh.material[key]=saved; mesh.material.needsUpdate=true;
  }
  pixels();
  window.__materialProbe={differences,channels:d.material.maps, lod:d.lods[0]};
  window.__materialDispose=()=>{disposeEntityMaterial(mesh.material); mesh.geometry.dispose();renderer.dispose();};
}
run().catch(error=>{window.__materialError=error.stack;});
`},
});
const pages = new Map(Object.entries({
  '/': ['text/html','<!doctype html><html><body style="margin:0"><canvas width="320" height="320"></canvas><script src="/app.js"></script></body></html>'],
  '/app.js': ['text/javascript',bundle.outputFiles[0].contents],
  '/entity.json':['application/json', JSON.stringify(descriptor)],
  '/generator.glb':['model/gltf-binary',readFileSync(resolve(source,lod.file))],
}));
const server=createServer((req,res)=>{
  const file=pages.get(req.url);
  if(!file){res.writeHead(404).end();return;}
  res.writeHead(200,{'Content-Type':file[0]});res.end(file[1]);
});
await new Promise(resolveListen=>server.listen(0,'127.0.0.1',resolveListen));
let browser;
try {
  browser=await chromium.launch({channel:'chrome',headless:true,args:['--enable-unsafe-swiftshader','--use-angle=swiftshader']});
  const page=await browser.newPage({viewport:{width:320,height:320}});
  await page.goto(`http://127.0.0.1:${server.address().port}`);
  await page.waitForFunction(()=>window.__materialProbe||window.__materialError, undefined, {timeout: 20000});
  const error=await page.evaluate(()=>window.__materialError);
  assert.equal(error,undefined);
  const result=await page.evaluate(()=>window.__materialProbe);
  for(const [key,channels] of Object.entries(result.differences)) assert.ok(channels>20,`${key}: ${channels} different color channels`);
  const record={mode:'isolated headless browser consumer, software WebGL',browser:browser.version(),...result};
  if (out) {
    mkdirSync(out, {recursive:true});
    await page.locator('canvas').screenshot({path:resolve(out,'generator-headless.png')});
    writeFileSync(resolve(out,'browser-material-probe.json'),JSON.stringify(record,null,2)+'\n');
  }
  console.log(JSON.stringify(record));
  await page.evaluate(()=>window.__materialDispose());
} finally {
  if(browser) await browser.close();
  await new Promise(resolveClose=>server.close(resolveClose));
}
