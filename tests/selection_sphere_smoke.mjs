import {chromium} from 'playwright';
import assert from 'node:assert/strict';
const base=process.argv[2]??'http://127.0.0.1:8881/';
const browser=await chromium.launch({headless:true,args:['--enable-unsafe-swiftshader']});
try {
 const page=await browser.newPage({viewport:{width:1440,height:1000}}),errors=[];
 page.on('pageerror',e=>errors.push(e.message));
 for(const aoi of ['anza_borrego_01','st_helens_01']) {
  await page.goto(`${base}?aoi=${aoi}&profile=mobile_ar&tour=0`);
  await page.waitForFunction(()=>window.tilepipe?.coverage==='settled'&&window.tilepipe.workbench.getState().selectableItems.length>2,null,{timeout:60000});
  await page.waitForTimeout(700);
  const points=await page.evaluate(async()=>{
   const v=window.tilepipe,group=v.rendererResources().entityGroup,r=v.renderer.domElement.getBoundingClientRect();
   v.controls.maxDistance=10;v.camera.position.sub(v.controls.target).multiplyScalar(1.8).add(v.controls.target);v.controls.update();v.camera.updateMatrixWorld();
   window.itemRaycastCalls=0;window.sphereRadii=[];window.generatorRadius=0;
   const meta=await (await fetch(new URL('data/entities/ent_generator_portable_a/entity.json',document.baseURI))).json();
   const points=[];group.updateWorldMatrix(true,true);
   const sample=group.children.find(mesh=>mesh.isInstancedMesh);
   const meshPrototype=Object.getPrototypeOf(Object.getPrototypeOf(sample));
   const originalRaycast=meshPrototype.raycast;
   meshPrototype.raycast=function(...args){if(this.geometry.type==='SphereGeometry')window.sphereRadii.push(this.matrixWorld.getMaxScaleOnAxis());return originalRaycast.apply(this,args);};
   group.traverse(mesh=>{if(!mesh.isInstancedMesh)return;mesh.raycast=()=>{window.itemRaycastCalls++;};mesh.geometry.computeBoundingBox();const m=mesh.matrix.clone();
    for(let i=0;i<mesh.count;i++){mesh.getMatrixAt(i,m);
     if(mesh.name==='ent_generator_portable_a'){
      const world=m.clone().premultiply(mesh.matrixWorld),{min,max}=meta.bbox_m;
      const center=v.controls.target.clone().set(...min).add(v.controls.target.clone().set(...max)).multiplyScalar(.5).applyMatrix4(world);
      const depth=-center.applyMatrix4(v.camera.matrixWorldInverse).z;
      const bounds=Math.hypot(...max.map((n,j)=>n-min[j]))/2*world.getMaxScaleOnAxis();
      window.generatorRadius=Math.max(window.generatorRadius,Math.max(bounds*1.15,24*Math.max(0,depth)/(r.height*v.camera.projectionMatrix.elements[5]))*1.08);
     }
     const p=mesh.geometry.boundingBox.getCenter(v.controls.target.clone()).applyMatrix4(m).applyMatrix4(mesh.matrixWorld).project(v.camera);if(Math.abs(p.x)<.8&&Math.abs(p.y)<.8)points.push({x:r.left+(p.x+1)*r.width/2+8,y:r.top+(1-p.y)*r.height/2});}
   });return points;
  });
  let picked=false;
  for(const point of points){await page.mouse.click(point.x,point.y);if(await page.evaluate(()=>!!window.tilepipe.workbench.getState().selectedItem)){picked=true;break;}}
  assert.ok(picked,'offset clicks select zoomed-out items');
  assert.equal(await page.evaluate(()=>window.itemRaycastCalls),0,'selection never raycasts scene item geometry');
  // Allow subpixel camera damping between sampling the generator and the pointer event.
  assert.ok(await page.evaluate(()=>window.generatorRadius>0&&window.sphereRadii.length>0&&window.sphereRadii.every(radius=>radius>=window.generatorRadius*.999)),'every hit sphere is at least generator-sized');
  await page.waitForTimeout(700);
  const rect=await page.locator('canvas').first().boundingBox();await page.mouse.click(rect.x+10,rect.y+10);
  assert.equal(await page.evaluate(()=>window.tilepipe.workbench.getState().selectedItem),null);
  console.log(`PASS ${aoi}: zoomed-out offset selection through invisible sphere, no item geometry raycasts, empty click clears`);
 }
 assert.deepEqual(errors,[]);
}finally{await browser.close();}
