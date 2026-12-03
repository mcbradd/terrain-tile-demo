import assert from 'node:assert/strict';
import {test} from 'node:test';
import * as THREE from 'three';
import {evaluateDisposal,evaluateResources,textureResidency} from '../tools/capture/performance/resources.mjs';
import {createResourceInventory,describeTarget,describeTexture} from '../viewer/src/resource_inventory.js';

test('texture allocation uses actual format, rectangular mip chain, layer and sample counts', () => {
  const texture = new THREE.Texture({width:256,height:128});
  texture.colorSpace = THREE.SRGBColorSpace;
  const [base] = describeTexture(texture,{id:'base-color',scope:'entities'});
  assert.equal(base.format,'srgb8_alpha8');
  assert.equal(base.levels,9);
  assert.equal(textureResidency(base),174764);
  const overlay = new THREE.DataTexture(new Uint8Array(64*16*2),64,16,THREE.RGFormat);
  overlay.mipmaps = [{width:64,height:16},{width:32,height:8},{width:16,height:4}];
  assert.equal(textureResidency(describeTexture(overlay,{id:'overlay'})[0]),2688);
  const volume = new THREE.Data3DTexture(new Uint8Array(64),8,4,2);
  volume.generateMipmaps = true;
  const parts = describeTexture(volume,{id:'volume'});
  assert.deepEqual(parts.map(item => item.layers),[2,1,1,1]);
  assert.throws(() => describeTexture(new THREE.CompressedTexture([],{width:32,height:32}),{id:'unsupported'}),
    /format|dimensions/i);
});

test('multisample scene target includes both resolves and multisample color plus depth', () => {
  const target = new THREE.WebGLRenderTarget(1920,1080,{
    samples:4,type:THREE.HalfFloatType,depthTexture:new THREE.DepthTexture(1920,1080,THREE.UnsignedShortType),
  });
  const textureId = texture => texture.isDepthTexture ? 'scene-depth' : 'scene-color';
  const items = describeTarget(target,{id:'scene',maxSamples:4,textureId});
  assert.deepEqual(items.map(item => [item.id,item.format,item.samples]),[
    ['scene-color','rgba16f',1],['scene-msaa-color-0','rgba16f',4],
    ['scene-depth','depth16',1],['scene-msaa-depth','depth16',4],
  ]);
  assert.equal(items.reduce((sum,item) => sum + textureResidency(item),0),103680000);
  assert.equal(describeTarget(target,{id:'scene',maxSamples:2,textureId})[1].samples,2);
  const diagnostic = new THREE.WebGLRenderTarget(640,360,{depthBuffer:false});
  assert.equal(describeTarget(diagnostic,{id:'diagnostic',maxSamples:4,textureId}).length,1);
  diagnostic.texture.colorSpace = THREE.SRGBColorSpace;
  const mobile = describeTarget(diagnostic,{id:'mobile',maxSamples:4,textureId})[0];
  assert.equal(mobile.format,'srgb8_alpha8');
  assert.equal(textureResidency(mobile),640*360*4);
});

function fixture() {
  const geometry = new THREE.BufferGeometry();
  const logicalTexture = new THREE.Texture({width:32,height:16});
  const sharedBacking = logicalTexture.clone();
  const material = new THREE.MeshBasicMaterial({map:logicalTexture});
  const terrain = new THREE.Mesh(geometry,material);
  const entity = new THREE.Mesh(geometry,new THREE.MeshBasicMaterial({map:sharedBacking}));
  const stem = new THREE.Mesh(geometry,material);
  const disc = new THREE.Mesh(geometry,material);
  const replayMarker = new THREE.Mesh(geometry,material);
  const xrLabel = new THREE.Mesh(geometry,material);
  const composite = new THREE.Mesh(geometry,material);
  const scene = new THREE.Scene();
  const terrainGroup = new THREE.Group(), entityGroup = new THREE.Group(), xrGroup = new THREE.Group();
  const compositeScene = new THREE.Scene();
  terrainGroup.add(terrain);
  entityGroup.add(entity,stem);
  xrGroup.add(xrLabel);
  compositeScene.add(composite);
  scene.add(terrainGroup,entityGroup,xrGroup,disc,replayMarker);
  const texture = {};
  const properties = new Map([[logicalTexture,{__webglTexture:texture}],[sharedBacking,{__webglTexture:texture}]]);
  const gl = {drawingBufferWidth:640,drawingBufferHeight:360,SAMPLES:1,DEPTH_BITS:2,STENCIL_BITS:3,
    getParameter:name => ({1:0,2:24,3:0})[name]};
  const renderer = {info:{memory:{geometries:1,textures:1},render:{calls:0,triangles:0}},
    properties,capabilities:{maxSamples:4},getContext:() => gl,getRenderTarget:() => null};
  const handles = {scene,terrainGroup,entityGroup,xrGroup,disc,replayMarker,compositeScene,renderer};
  return {terrain,entity,stem,disc,replayMarker,xrLabel,composite,logicalTexture,sharedBacking,handles};
}

function draw(renderer, mesh, triangles, calls=1) {
  mesh.onBeforeRender(renderer);
  renderer.info.render.calls += calls;
  renderer.info.render.triangles += triangles;
  mesh.onAfterRender(renderer);
}

test('pass ledger reconciles actual submissions including shared geometry, stems, disc, projection and XR UI', () => {
  const fixtureScene = fixture();
  const {handles,terrain,entity,stem,disc,replayMarker,xrLabel,composite} = fixtureScene;
  const {renderer} = handles;
  let heroHooks = 0;
  entity.onBeforeRender = () => heroHooks++;
  const original = entity.onBeforeRender;
  const ledger = createResourceInventory();
  ledger.beginFrame(handles);
  draw(renderer,terrain,100);
  draw(renderer,entity,248,2);
  draw(renderer,stem,12);
  draw(renderer,disc,60);
  draw(renderer,replayMarker,10);
  draw(renderer,xrLabel,2);
  draw(renderer,composite,1);
  const frame = ledger.endFrame(handles,{encodedProfileBytes:19000,terrainSamples:6});
  assert.equal(frame.status,'current');
  assert.equal(heroHooks,1);
  assert.equal(frame.passes.find(pass => pass.id === 'entities').triangles,260);
  assert.equal(frame.passes.find(pass => pass.id === 'entities').draws,3);
  assert.equal(frame.passes.find(pass => pass.id === 'xr-spatial-ui').triangles,2);
  assert.equal(frame.textures.filter(item => item.id.startsWith('texture-')).length,1);
  assert.equal(frame.textures.find(item => item.id === 'default-depth-stencil').format,'depth24stencil8');
  const budget = {frame_tris_max:500,terrain_tris_max:150,entity_tris_max:300,draw_calls_max:10,
    texture_bytes_max:3000000,max_texture_dim:2048,terrain_tex_samples_max:8,web_payload_bytes_max:20000};
  assert.deepEqual(evaluateResources(frame,budget,frame.inventory).totals,{
    frameTriangles:433,terrainTriangles:100,entityTriangles:260,draws:8,textureBytes:1845968,
  });
  ledger.dispose();
  assert.equal(entity.onBeforeRender,original);
});

test('unseen renderer draw/texture and inaccessible XR target fail closed', () => {
  const {handles,terrain} = fixture();
  const {renderer} = handles;
  const ledger = createResourceInventory();
  ledger.beginFrame(handles);
  draw(renderer,terrain,100);
  renderer.info.render.calls++;
  renderer.info.memory.textures++;
  const result = ledger.endFrame({...handles,xrLayer:{}},{encodedProfileBytes:1000,terrainSamples:1});
  assert.equal(result.status,'unavailable');
  assert.deepEqual(result.errors,[
    'external-xr-framebuffer-allocation-unavailable','unreconciled-texture-handles','unreconciled-render-passes',
  ]);
  ledger.dispose();
});

test('renderer-owned compiled PBR lookup is counted as exact RG16F overhead', () => {
  const {handles,entity} = fixture();
  const lookup = new THREE.DataTexture(new Uint16Array(16*16*2),16,16,THREE.RGFormat,THREE.HalfFloatType);
  handles.renderer.properties.set(entity.material,{uniforms:{dfgLUT:{value:lookup}}});
  handles.renderer.properties.set(lookup,{__webglTexture:{}});
  handles.renderer.info.memory.textures++;
  const ledger = createResourceInventory();
  const sample = ledger.snapshot(handles);
  assert.equal(sample.status,'current');
  const allocation = sample.textures.find(item => item.format === 'rg16f');
  assert.equal(allocation.scope,'overhead');
  assert.equal(textureResidency(allocation),1024);
  ledger.dispose();
});

test('retained and disposed targets distinguish transient overlap from CPU-only staging', () => {
  const {handles} = fixture();
  const {renderer} = handles;
  const ledger = createResourceInventory();
  const coarse = new THREE.WebGLRenderTarget(1920,1080,{type:THREE.HalfFloatType});
  const incoming = new THREE.WebGLRenderTarget(1920,1080,{type:THREE.HalfFloatType});
  function alloc(target) {
    renderer.properties.set(target,{__webglFramebuffer:{}});
    renderer.properties.set(target.texture,{__webglTexture:{}});
    renderer.info.memory.textures++;
  }
  function dispose(target) {
    renderer.properties.delete(target);
    renderer.properties.delete(target.texture);
    renderer.info.memory.textures--;
    target.dispose();
  }
  alloc(coarse);
  const base = ledger.snapshot({...handles,sceneTarget:coarse});
  assert.equal(base.counts.renderTargets,1);
  const pending = ledger.snapshot({...handles,sceneTarget:coarse,pending:{geometries:[{}],textures:[incoming.texture]}});
  assert.deepEqual(pending.pendingCpu,{geometries:1,textures:1});
  assert.deepEqual(pending.counts,base.counts);
  alloc(incoming);
  const overlap = ledger.snapshot({...handles,sceneTarget:incoming});
  assert.equal(overlap.counts.renderTargets,2);
  assert.equal(overlap.counts.textures,3);
  assert(overlap.textures.reduce((sum,item) => sum + textureResidency(item),0) > 32 * 1024 * 1024);
  dispose(coarse);
  const restored = ledger.snapshot({...handles,sceneTarget:incoming});
  assert.deepEqual(restored.counts,base.counts);
  const cycles = Array.from({length:20},(_,i) => ({cycleId:'cycle-' + i,disposed:true,...restored.counts}));
  assert.equal(evaluateDisposal(base.counts,cycles).status,'pass');
  cycles[19].renderTargets++;
  assert.equal(evaluateDisposal(base.counts,cycles).status,'fail');
  ledger.dispose();
});
