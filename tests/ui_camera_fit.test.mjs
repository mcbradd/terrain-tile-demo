import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Vector3} from 'three';
import {OrbitControls} from 'three/addons/controls/OrbitControls.js';
import {createCamera, DEFAULT_VIEW, resetView} from '../viewer/src/camera.js';
import {createTerrainView} from '../viewer/src/ui/scene/camera-bridge.js';

const canvasRect = {left:20,top:70,width:1000,height:750};
const visibleRect = {...canvasRect,height:580};
const margin = 24;

function fixture(t) {
  const canvas = new EventTarget();
  const camera = createCamera(canvasRect.width/canvasRect.height);
  const controls = new OrbitControls(camera);
  controls.minDistance = 0.3;
  controls.maxDistance = 3;
  controls.enableDamping = true;
  resetView(camera,controls);
  camera.position.multiplyScalar(0.65);
  controls.target.set(0.18,0.08,-0.06);
  controls.update();
  const tile = {extent_m:8000,table:{scale:8000},height:{min:300,max:1300}};
  const viewer = {camera,controls,tile,exaggeration:1.5};
  let now = 0;
  let next = 0;
  const scheduled = new Map();
  const request = Object.getOwnPropertyDescriptor(globalThis,'requestAnimationFrame');
  const cancel = Object.getOwnPropertyDescriptor(globalThis,'cancelAnimationFrame');
  t.mock.method(performance,'now',()=>now);
  globalThis.requestAnimationFrame = callback => {scheduled.set(++next,callback);return next;};
  globalThis.cancelAnimationFrame = id => scheduled.delete(id);
  const bridge = createTerrainView({viewer,canvas,resetView,defaultView:DEFAULT_VIEW});
  t.after(()=>{
    bridge.dispose();
    if (request) Object.defineProperty(globalThis,'requestAnimationFrame',request);
    else delete globalThis.requestAnimationFrame;
    if (cancel) Object.defineProperty(globalThis,'cancelAnimationFrame',cancel);
    else delete globalThis.cancelAnimationFrame;
  });
  function advance(time) {
    now = time;
    for (const [id,callback] of [...scheduled]) if (scheduled.delete(id)) callback(now);
  }
  const fit = options => bridge.fit(visibleRect,{canvasRect,margin,...options});
  const pose = () => ({eye:camera.position.toArray(),target:controls.target.toArray(),view:{...camera.view}});
  return {bridge,canvas,camera,controls,scheduled,advance,pose,fit};
}

test('deliberate Fit eases over 600 ms and reaches the direct fit projection', t => {
  const {advance, camera, fit, pose, scheduled} = fixture(t);
  const start = pose();
  fit({deliberate:true});
  assert.deepEqual(pose(),start,'Fit leaves the current frame in place');
  advance(75);
  const early = pose();
  advance(300);
  const middle = pose();
  advance(599);
  assert.equal(scheduled.size,1);
  advance(600);
  const end = pose();
  assert.equal(scheduled.size,0);
  assert.notDeepEqual(start.eye,end.eye);
  assert.notDeepEqual(start.target,end.target);
  assert(Math.abs(middle.view.offsetY-end.view.offsetY/2)<1e-9);
  assert(early.view.offsetY<end.view.offsetY/4,'ease starts more slowly than a linear tween');
  assert.equal(end.view.offsetY,85);
  for (const x of [-0.5,0.5]) for (const z of [-0.5,0.5]) for (const y of [0.01,0.1975]) {
    const point = new Vector3(x,y,z).project(camera);
    const px = canvasRect.width*(1+point.x)/2;
    const py = canvasRect.height*(1-point.y)/2;
    assert(px >= margin && px <= visibleRect.width-margin);
    assert(py >= margin && py <= visibleRect.height-margin);
  }
});

test('startup/layout fits and deliberate reduced-motion fits are immediate', t => {
  const {fit, pose, scheduled} = fixture(t);
  const start = pose();
  fit({deliberate:true,reducedMotion:true});
  assert.notDeepEqual(pose().eye,start.eye);
  assert.equal(pose().view.offsetY,85);
  assert.equal(scheduled.size,0);
  fit({deliberate:false});
  assert.equal(scheduled.size,0);
});

test('orbit input, orientation and graphics loss stop an active fit and dispose removes its listeners', t => {
  const {advance,bridge,canvas,controls,fit,pose,scheduled} = fixture(t);
  fit({deliberate:true});
  advance(90);
  const interrupted = pose();
  controls.dispatchEvent({type:'start'});
  advance(600);
  assert.deepEqual(pose(),interrupted);
  fit({deliberate:true});
  bridge.view({type:'orientation',value:'top'});
  const top = pose();
  advance(350);
  assert.deepEqual(pose(),top);
  fit({deliberate:true});
  canvas.dispatchEvent(new Event('webglcontextlost'));
  assert.equal(scheduled.size,0);
  fit({deliberate:true});
  bridge.dispose();
  fit({deliberate:true});
  controls.dispatchEvent({type:'start'});
  assert.equal(scheduled.size,1,'disposed bridge no longer listens for orbit input');
  bridge.cancelFit();
  assert.equal(scheduled.size,0);
});
