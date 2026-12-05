import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import {createSceneItemSpherePicker} from '../viewer/src/scene-item-picker.js';

function fixture(distance=10) {
  const camera=new THREE.PerspectiveCamera(40,1,.01,100);
  camera.position.set(0,0,distance);camera.lookAt(0,0,0);camera.updateMatrixWorld();
  const mesh=new THREE.InstancedMesh(new THREE.BoxGeometry(.02,.02,.02),new THREE.MeshBasicMaterial(),1);
  mesh.setMatrixAt(0,new THREE.Matrix4());
  const item={mesh,index:0,selectionId:'test-0',meta:{bbox_m:{min:[-.01,-.01,-.01],max:[.01,.01,.01]}}};
  const terrainGroup=new THREE.Group();
  const viewer={camera,activeSurfaceId:'test',toggles:{entities:true}};
  const args={rect:{width:800,height:800},rendered:{activeSurfaceId:'test'},viewer,instances:[item],terrainGroup};
  const picker=createSceneItemSpherePicker();
  return {args,item,pick:(x=400,y=400)=>picker({...args,x,y})};
}

test('sphere accepts near misses even when zoomed out without raycasting item geometry',()=>{
  for(const distance of [2,10,30]) {
    const f=fixture(distance);
    f.item.mesh.raycast=()=>{throw Error('item geometry must not be used for picking');};
    assert.equal(f.pick(409).id,'test-0');
    assert.equal(f.pick(440),null);
    assert.equal(f.args.terrainGroup.children.length,0,'proxy is not added to the rendered scene');
  }
});
test('hidden items, stale surfaces and disabled entities cannot be selected',()=>{
  const f=fixture();f.item.mesh.visible=false;assert.equal(f.pick(),null);
  f.item.mesh.visible=true;f.args.viewer.toggles.entities=false;assert.equal(f.pick(),null);
  f.args.viewer.toggles.entities=true;f.args.rendered.activeSurfaceId='old';assert.equal(f.pick(),null);
});
test('terrain blocks selection and the closest overlapping sphere wins',()=>{
  const f=fixture();
  const nearMesh=f.item.mesh.clone();nearMesh.setMatrixAt(0,new THREE.Matrix4().makeTranslation(0,0,2));
  f.args.instances.push({...f.item,mesh:nearMesh,selectionId:'near'});
  assert.equal(f.pick().id,'near');
  const wall=new THREE.Mesh(new THREE.PlaneGeometry(10,10),new THREE.MeshBasicMaterial());
  wall.position.z=5;wall.updateMatrixWorld();f.args.terrainGroup.add(wall);
  assert.equal(f.pick(),null);
});
test('sphere follows instance and parent transforms and encloses large items',()=>{
  const f=fixture();const parent=new THREE.Group();parent.position.x=1;parent.add(f.item.mesh);
  f.item.mesh.setMatrixAt(0,new THREE.Matrix4().makeTranslation(-1,0,0));
  f.item.meta.bbox_m={min:[-1,-1,-1],max:[1,1,1]};
  assert.equal(f.pick(480).id,'test-0');
});

test('small items inherit the transformed generator sphere minimum',()=>{
  const f=fixture();
  assert.equal(f.pick(445),null,'outside the ordinary small-item sphere');
  const generatorMesh=f.item.mesh.clone();
  generatorMesh.setMatrixAt(0,new THREE.Matrix4().makeScale(2,2,2).setPosition(3,0,0));
  f.args.instances.push({...f.item,mesh:generatorMesh,selectionId:'generator',
    entry:{entity:'ent_generator_portable_a'},meta:{bbox_m:{min:[-.3,-.3,-.3],max:[.3,.3,.3]}}});
  assert.equal(f.pick(445).id,'test-0','generator world scale expands the small item hit area');
  generatorMesh.setMatrixAt(0,new THREE.Matrix4().makeScale(.1,.1,.1).setPosition(3,0,0));
  assert.equal(f.pick(445),null,'minimum updates with generator scale');
});
