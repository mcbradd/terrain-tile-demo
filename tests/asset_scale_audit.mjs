import {build} from 'esbuild';
import {chromium} from 'playwright';
import {mkdir,writeFile,readFile} from 'node:fs/promises';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
const base=process.argv[2] ?? 'https://mcbradd.github.io/terrain-tile-demo/';
const bundle=await build({stdin:{resolveDir:process.cwd(),contents:`
import {Vector3} from 'three';
import {GLTFLoader} from 'three/addons/loaders/GLTFLoader.js';
import {loadPbrEntity,disposeEntityMaterial} from './viewer/src/entity_materials.js';
export async function audit(base) {
 const avocadoBytes=await fetch(base+'avocado-reference.glb').then(r=>r.arrayBuffer());
 const avocado=await new GLTFLoader().parseAsync(avocadoBytes,'');avocado.scene.updateMatrixWorld(true);
 let avocadoMesh;avocado.scene.traverse(n=>{if(n.isMesh)avocadoMesh=n;});
 const avocadoGeometry=avocadoMesh.geometry.clone().applyMatrix4(avocadoMesh.matrixWorld);
 avocadoGeometry.computeBoundingBox();
 const avocadoDimensions=avocadoGeometry.boundingBox.getSize(new Vector3()).toArray();
 avocadoGeometry.dispose();avocadoMesh.geometry.dispose();avocadoMesh.material.userData.portableOwned=true;disposeEntityMaterial(avocadoMesh.material);
 const rows=(await fetch(base+'data/entities/library.json').then(r=>r.json())).entities;
 const results=[];
 for(const row of rows) {
  const descriptor=await fetch(base+'data/entities/'+row.entity_json).then(r=>r.json());
  for(const lod of descriptor.lods) {
   const bytes=new Uint8Array(await fetch(base+'data/entities/'+row.id+'/'+lod.file).then(r=>r.arrayBuffer()));
   const raw=await new GLTFLoader().parseAsync(bytes.buffer,'');raw.scene.updateMatrixWorld(true);
   let mesh;raw.scene.traverse(n=>{if(n.isMesh)mesh=n;});
   const geometry=mesh.geometry.clone().applyMatrix4(mesh.matrixWorld);
   geometry.rotateY((lod.placement?.yaw_degrees??0)*Math.PI/180);geometry.computeBoundingBox();
   const original=row.id==='ent_scan_avocado_a' ? avocadoDimensions : geometry.boundingBox.getSize(new Vector3()).toArray();
   const loaded=await loadPbrEntity(new GLTFLoader(),bytes,descriptor,lod);loaded.geometry.computeBoundingBox();
   const displayed=loaded.geometry.boundingBox.getSize(new Vector3()).toArray();
   const scales=displayed.map((v,i)=>v/original[i]);
   results.push({id:row.id,lod:lod.n,original,displayed,scales,distortion:Math.max(...scales)/Math.min(...scales),original_export:!!lod.original_export});
   geometry.dispose();mesh.geometry.dispose();mesh.material.userData.portableOwned=true;disposeEntityMaterial(mesh.material);
   loaded.geometry.dispose();disposeEntityMaterial(loaded.material);
  }
 }
 return results;
}`},bundle:true,format:'iife',globalName:'ScaleAudit',write:false});
const browser=await chromium.launch({channel:'chrome'});
try {
 const page=await browser.newPage({bypassCSP:true});
 const reference=await readFile('assets/tripo/Avocado_reference.glb');
 assert.equal(createHash('sha256').update(reference).digest('hex'),'f0a6387f0398c5c35ffa6097ba968df9015817ce3d4b01030d0ac76689082739');
 await page.route('**/avocado-reference.glb',r=>r.fulfill({contentType:'model/gltf-binary',body:reference}));
 await page.route('**/scale-audit',r=>r.fulfill({contentType:'text/html',body:'<!doctype html>'}));
 await page.goto(new URL('scale-audit',base).href);await page.addScriptTag({content:bundle.outputFiles[0].text});
 const results=await page.evaluate(base=>ScaleAudit.audit(base),base);
 await mkdir('build',{recursive:true});await writeFile(process.argv[3] ?? 'build/asset-scale-audit.json',JSON.stringify(results,null,2));
 for(const row of results) console.log(`${row.id} LOD${row.lod}: axis distortion ${row.distortion.toFixed(4)}x; scale ${row.scales.map(v=>v.toFixed(4)).join(', ')}`);
 assert.equal(results.length,24);
 for(const row of results) {
   assert.ok(row.distortion<=1.001,JSON.stringify(row));
   const finest=results.find(r=>r.id===row.id && r.lod===0);
   row.displayed.forEach((value,axis)=>assert.ok(Math.abs(value/finest.displayed[axis]-1)<=.05,
     row.id+' LOD'+row.lod+' changed dimensions on axis '+axis));
 }
 console.log('PASS all eight assets: uniform original proportions and consistent dimensions across 24 LODs');
}finally{await browser.close();}
