import {chromium} from 'playwright';
import assert from 'node:assert/strict';
const base=process.argv[2]??'http://127.0.0.1:8881/';
const browser=await chromium.launch({headless:true,args:['--enable-unsafe-swiftshader']});
try {
const page=await browser.newPage({viewport:{width:1440,height:1000}});
const errors=[];page.on('pageerror',e=>errors.push(e.message));
for(const aoi of ['anza_borrego_01','st_helens_01']) {
await page.goto(`${base}?aoi=${aoi}&profile=workstation`);
await page.waitForFunction(()=>window.tilepipe?.coverage==='settled',null,{timeout:60000});
await page.waitForTimeout(600);
const original=await page.evaluate(()=>window.tilepipe.controls.target.toArray());
const points=await page.evaluate(()=>{
 const v=window.tilepipe,group=v.rendererResources().entityGroup,canvas=v.renderer.domElement,r=canvas.getBoundingClientRect(),points=[];
 group.updateWorldMatrix(true,true);
 group.traverse(mesh=>{if(!mesh.isInstancedMesh)return;mesh.geometry.computeBoundingBox();const matrix=mesh.matrix.clone();
 for(let i=0;i<mesh.count;i++){mesh.getMatrixAt(i,matrix);const p=mesh.geometry.boundingBox.getCenter(v.controls.target.clone()).applyMatrix4(matrix).applyMatrix4(mesh.matrixWorld).project(v.camera);if(Math.abs(p.x)<.9&&Math.abs(p.y)<.9)points.push({x:r.left+(p.x+1)*r.width/2,y:r.top+(1-p.y)*r.height/2});}});return points;
});
let picked=false;
for(const p of points){await page.mouse.click(p.x,p.y);if(await page.evaluate(()=>!!window.tilepipe.workbench.getState().selectedItem)){picked=true;break;}}
assert.ok(picked,'click a visible object');
await page.waitForTimeout(700);
const selected=await page.evaluate(()=>({target:window.tilepipe.controls.target.toArray(),position:window.tilepipe.camera.position.toArray(),pan:window.tilepipe.controls.enablePan}));
assert.notDeepEqual(selected.target,original);assert.equal(selected.pan,false);
const canvas=page.locator('canvas').first();await canvas.focus();await page.keyboard.press('ArrowRight');await page.waitForTimeout(300);
const rotated=await page.evaluate(()=>({target:window.tilepipe.controls.target.toArray(),position:window.tilepipe.camera.position.toArray(),selected:!!window.tilepipe.workbench.getState().selectedItem}));
assert.deepEqual(rotated.target,selected.target);assert.notDeepEqual(rotated.position,selected.position);assert.ok(rotated.selected);
await page.keyboard.press('Shift+ArrowRight');
assert.deepEqual(await page.evaluate(()=>window.tilepipe.controls.target.toArray()),selected.target);
await page.getByRole('button',{name:'Fit',exact:true}).click();
await page.waitForTimeout(700);
assert.deepEqual(await page.evaluate(()=>window.tilepipe.controls.target.toArray()),selected.target);
const box=await canvas.boundingBox();await page.mouse.move(box.x+box.width*.5,box.y+box.height*.6);await page.mouse.down();await page.mouse.move(box.x+box.width*.5+70,box.y+box.height*.6,{steps:8});await page.mouse.up();await page.waitForTimeout(300);
assert.deepEqual(await page.evaluate(()=>window.tilepipe.controls.target.toArray()),selected.target);
assert.ok(await page.evaluate(()=>!!window.tilepipe.workbench.getState().selectedItem),'drag retains selection');
await page.mouse.click(box.x+10,box.y+10);await page.waitForTimeout(100);
assert.equal(await page.evaluate(()=>window.tilepipe.workbench.getState().selectedItem),null);
assert.deepEqual(await page.evaluate(()=>window.tilepipe.controls.target.toArray()),original);
assert.equal(await page.evaluate(()=>window.tilepipe.controls.enablePan),true);
console.log(`PASS ${aoi}: object click, keyboard and mouse orbit, drag retains selection, empty click clears and restores target`);
}
assert.deepEqual(errors,[]);console.log('PASS no browser errors');
}finally{await browser.close();}

