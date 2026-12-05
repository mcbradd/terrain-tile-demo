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
  const points=await page.evaluate(()=>{
   const v=window.tilepipe,group=v.rendererResources().entityGroup,r=v.renderer.domElement.getBoundingClientRect();
   v.controls.maxDistance=10;v.camera.position.sub(v.controls.target).multiplyScalar(1.8).add(v.controls.target);v.controls.update();v.camera.updateMatrixWorld();
   window.itemRaycastCalls=0;window.sphereRaycastCalls=0;
   const points=[];group.updateWorldMatrix(true,true);
   const sample=group.children.find(mesh=>mesh.isInstancedMesh);
   const meshPrototype=Object.getPrototypeOf(Object.getPrototypeOf(sample));
   const originalRaycast=meshPrototype.raycast;
   meshPrototype.raycast=function(...args){if(this.geometry.type==='SphereGeometry')window.sphereRaycastCalls++;return originalRaycast.apply(this,args);};
   group.traverse(mesh=>{if(!mesh.isInstancedMesh)return;mesh.raycast=()=>{window.itemRaycastCalls++;};mesh.geometry.computeBoundingBox();const m=mesh.matrix.clone();
    for(let i=0;i<mesh.count;i++){mesh.getMatrixAt(i,m);
     const p=mesh.geometry.boundingBox.getCenter(v.controls.target.clone()).applyMatrix4(m).applyMatrix4(mesh.matrixWorld).project(v.camera);if(Math.abs(p.x)<.8&&Math.abs(p.y)<.8)points.push({x:r.left+(p.x+1)*r.width/2+8,y:r.top+(1-p.y)*r.height/2});}
   });return points;
  });
  let picked=false;
  for(const point of points){await page.mouse.click(point.x,point.y);if(await page.evaluate(()=>!!window.tilepipe.workbench.getState().selectedItem)){picked=true;break;}}
  assert.ok(picked,'offset clicks select zoomed-out items');
  assert.equal(await page.evaluate(()=>window.itemRaycastCalls),0,'selection never raycasts scene item geometry');
  assert.ok(await page.evaluate(()=>window.sphereRaycastCalls>0),'selection uses invisible sphere proxies');
  await page.waitForTimeout(700);
  const rect=await page.locator('canvas').first().boundingBox();await page.mouse.click(rect.x+10,rect.y+10);
  assert.equal(await page.evaluate(()=>window.tilepipe.workbench.getState().selectedItem),null);
  console.log(`PASS ${aoi}: zoomed-out offset selection through invisible sphere, no item geometry raycasts, empty click clears`);
 }
 assert.deepEqual(errors,[]);
}finally{await browser.close();}
