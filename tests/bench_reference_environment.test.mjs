import assert from 'node:assert/strict';
import test from 'node:test';
import {qualifyReference, REFERENCE_LAYOUT} from '../tools/capture/performance/reference_environment.mjs';

const adapter = {vendorId:0x10de,deviceId:0x2684,name:'RTX 4090'};
const fixture = {
  device:{devices:[adapter],webgl:'enabled',glRenderer:'ANGLE (NVIDIA, GeForce RTX 4090)'},
  idle:{foreground:true,refreshHz:59.94},
  displays:[{...adapter,width:3840,height:2160,refreshHz:59}],
  observed:{...REFERENCE_LAYOUT.viewport,renderer:'ANGLE (NVIDIA, GeForce RTX 4090)',rendererSource:'unmasked-webgl',
    drawingBuffer:REFERENCE_LAYOUT.drawingBuffer,visibility:'visible',hasFocus:true},
};

test('known native GPU and independent foreground cadence qualify the planned workbench layout',()=>{
  const result=qualifyReference(fixture);
  assert.deepEqual(result,{hardware:true,cadence:true,viewport:true,drawingBuffer:true,foreground:true});
});

test('masked renderer, software feature and missing OS adapter cannot qualify as hardware',()=>{
  assert.equal(qualifyReference({...fixture,observed:{...fixture.observed,rendererSource:'masked-webgl'}}).hardware,false);
  assert.equal(qualifyReference({...fixture,device:{...fixture.device,softwareRendering:true}}).hardware,false);
  assert.equal(qualifyReference({...fixture,displays:[]}).hardware,false);
});

test('page viewport cannot substitute for the planned scene buffer, or a 60 Hz display',()=>{
  const wrong=qualifyReference({...fixture,idle:{...fixture.idle,refreshHz:30},
    observed:{...fixture.observed,drawingBuffer:REFERENCE_LAYOUT.viewport}});
  assert.equal(wrong.viewport,true);
  assert.equal(wrong.drawingBuffer,false);
  assert.equal(wrong.cadence,false);
});
