import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync, writeFileSync} from 'node:fs';
import {build} from 'esbuild';
import {chromium} from 'playwright';

const base = process.argv[2] ?? 'http://127.0.0.1:8876/';
const capture = process.argv.includes('--capture');
const exports = JSON.parse(readFileSync('assets/tripo/exports.json')).exports;
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const originalLimit = Number(readFileSync('entity_lods.toml','utf8').match(/\[\[lod\]\][\s\S]*?tris_max\s*=\s*(\d+)/)[1]);
const library = await (await fetch(new URL('data/entities/library.json',base))).json();
const revisions = await (await fetch(new URL('data/entities/revisions.json',base))).json();
const bundle = await build({stdin:{resolveDir:process.cwd(),contents:`
import * as THREE from 'three';
import {GLTFLoader} from 'three/addons/loaders/GLTFLoader.js';
import {loadPbrEntity, disposeEntityMaterial, createEntityLighting} from './viewer/src/entity_materials.js';
import {evaluatePortableTriangleLimit, makeTriangleFailureFixture} from './viewer/src/portable_validation.js';
export async function inspect(base,id) {
 const descriptor=await (await fetch(base+'data/entities/'+id+'/entity.json')).json();
 const sizes=[];
 let thumbnail;
 for(const lod of descriptor.lods) {
  const bytes=new Uint8Array(await (await fetch(base+'data/entities/'+id+'/'+lod.file)).arrayBuffer());
  const item=await loadPbrEntity(new GLTFLoader(),bytes,descriptor,lod);
  item.geometry.computeBoundingBox();
  sizes.push({n:lod.n,triangles:item.geometry.index.count/3,
   dimensions:item.geometry.boundingBox.getSize(new THREE.Vector3()).toArray(),
   textureWidth:item.material.map.image.width});
  if(lod.n===0) {
   const renderer=new THREE.WebGLRenderer({antialias:true,preserveDrawingBuffer:true});
   renderer.setSize(256,256);renderer.setClearColor(0xe4e5e2);
   const scene=new THREE.Scene();scene.add(createEntityLighting());scene.add(new THREE.Mesh(item.geometry,item.material));
   const center=item.geometry.boundingBox.getCenter(new THREE.Vector3());
   const radius=item.geometry.boundingBox.getSize(new THREE.Vector3()).length()/2;
   const camera=new THREE.PerspectiveCamera(37,1,radius/30,radius*80);
   camera.position.copy(center).add(new THREE.Vector3(1,.6,1.3).normalize().multiplyScalar(radius*3.7));
   camera.lookAt(center);renderer.render(scene,camera);thumbnail=renderer.domElement.toDataURL();
   renderer.dispose();renderer.forceContextLoss();
  }
  if(id==='ent_generator_portable_a'&&lod.n===2) {
   if(evaluatePortableTriangleLimit(bytes,500).status!=='pass' ||
      evaluatePortableTriangleLimit(makeTriangleFailureFixture(bytes,500),500).status!=='fail') throw Error('Demo fixture changed');
  }
  item.geometry.dispose();disposeEntityMaterial(item.material);
 }
 return {sizes,thumbnail,bounds:descriptor.bbox_m};
}`},bundle:true,format:'iife',globalName:'TripoProbe',write:false});
const browser = await chromium.launch({headless:true,args:['--enable-unsafe-swiftshader']});
try {
 const page=await browser.newPage({bypassCSP:true});
 // Empty same-origin page avoids retaining a terrain scene alongside each 4K asset.
 await page.route('**/tripo-probe', route=>route.fulfill({contentType:'text/html',body:'<!doctype html><title>Tripo original export check</title>'}));
 await page.goto(new URL('tripo-probe',base).href);
 await page.addScriptTag({content:bundle.outputFiles[0].text});
 for(const asset of library.entities) {
  const {sizes}=await page.evaluate(async ({base,id})=>TripoProbe.inspect(base,id),{base,id:asset.id});
  const reference=sizes[0].dimensions;
  const differences=sizes.slice(1).map(lod=>lod.dimensions.map((size,i)=>Math.abs(size/reference[i]-1)));
  console.log('SCALE',asset.id,JSON.stringify(sizes.map(l=>l.dimensions)),JSON.stringify(differences));
  assert.ok(differences.flat().every(delta=>delta<=0.05),asset.id+' LOD dimensions differ by more than 5%');
 }
 for(const original of exports) {
  const entry=library.entities.find(row=>row.id===original.id);
  assert.equal(entry.lods[0].tris_max,originalLimit,'published original LOD0 ceiling');
  assert.ok(entry.lods[0].tris<=originalLimit,'original LOD0 fits configured ceiling');
  const descriptorBytes=Buffer.from(await (await fetch(new URL('data/entities/'+entry.entity_json,base))).arrayBuffer());
  assert.equal(sha256(descriptorBytes),entry.content_sha256,'published descriptor hash');
  const descriptor=JSON.parse(descriptorBytes);
  const current=revisions.assets.find(row=>row.id===original.id&&row.current);
  assert.equal(current.lods[0].tris_max,originalLimit,'revision original LOD0 ceiling');
  assert.equal(current.validation.status,'unavailable','no inherited Blender proof for original');
  assert.equal(current.descriptor.sha256,entry.content_sha256);
  assert.equal(current.revision,descriptor.revision);
  const brief=await fetch(new URL(`data/entities/${original.id}/${descriptor.brief.file}`,base));
  assert.equal(sha256(Buffer.from(await brief.arrayBuffer())),descriptor.brief.sha256);
  const url=new URL(`data/entities/${original.id}/${original.id}_LOD0.glb`,base);
  const response=await fetch(url);assert.ok(response.ok);
  assert.equal(createHash('sha256').update(Buffer.from(await response.arrayBuffer())).digest('hex'),original.sha256);
  const result=await page.evaluate(async ({base,id})=>TripoProbe.inspect(base,id),{base,id:original.id});
  assert.equal(result.sizes[0].textureWidth,descriptor.lods[0].material.atlas.width);
  for(const derived of original.derived_lods ?? []) {
   assert.equal(descriptor.lods[derived.n].sha256,derived.sha256,'existing Blender LOD identity');
  }
  const proportions=JSON.parse(readFileSync('assets/tripo/proportions.json')).assets;
  const expectedDimensions = proportions.find(row=>row.id===original.id)?.dimensions ?? (original.id === 'ent_generator_portable_a'
    ? [1.504, 1.9, 2.399]
    : result.bounds.max.map((max,i) => max-result.bounds.min[i]));
  result.sizes[0].dimensions.forEach((value,i) => {
    assert.ok(Math.abs(value-expectedDimensions[i])<0.001,
      `${original.id} LOD0 axis ${i}: expected ${expectedDimensions[i]}, got ${value}`);
  });
  if(capture) writeFileSync(`assets/tripo/${original.id}_thumb.png`,Buffer.from(result.thumbnail.split(',')[1],'base64'));
  console.log(`PASS ${original.id}: original SHA-256, PBR maps, scene bounds, matching Blender LODs`);
 }
 console.log('PASS deliberate 501 / 500 triangle violation and corrected original LOD2');
} finally {await browser.close();}
