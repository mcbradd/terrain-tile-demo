import assert from 'node:assert/strict';
import {test} from 'node:test';
import {checkLiveUnityReference,verifyUnityHardware} from '../tools/release/live_pages_smoke.mjs';

const renderer='ANGLE (NVIDIA, NVIDIA GeForce RTX 4090 (0x00002684) Direct3D11 vs_5_0 ps_5_0, D3D11)';
const viewport={width:1280,height:760,dpr:1.0000000521540642};
const reference={viewport,renderer};
const device={vendorId:0x10de,deviceId:0x2684,driverVersion:'32.0.16.1742'};
const observed={...viewport,renderer,rendererSource:'unmasked-webgl',visibility:'visible',hasFocus:true,
  hardware:{devices:[device],webgl:'enabled',softwareRendering:false,glRenderer:renderer,
    cdpGlRenderer:renderer.slice(0,-1)+'-'+device.driverVersion+')'},displays:[device]};

test('live Unity hardware checks the active display, exact renderer, focus and planned viewport',()=>{
  verifyUnityHardware(reference,observed);
  for(const unusable of [{...observed,hasFocus:false},{...observed,dpr:1.25},
    {...observed,hardware:{...observed.hardware,softwareRendering:true}},
    {...observed,displays:[{...device,deviceId:0x2685}]},
    {...observed,rendererSource:'generic-webgl'}]) {
    assert.throws(()=>verifyUnityHardware(reference,unusable),/active reference GPU/);
  }
  assert.throws(()=>verifyUnityHardware({...reference,renderer:'Unrelated GPU'},observed),/active reference GPU/);
});

test('loopback is ineligible for named live hardware proof before launching a browser',async()=>{
  await assert.rejects(checkLiveUnityReference({address:'http://127.0.0.1/terrain-tile-demo/'}),/public Pages origin/);
});
