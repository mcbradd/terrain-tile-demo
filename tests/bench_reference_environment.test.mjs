import assert from 'node:assert/strict';
import test from 'node:test';
import {qualifyReference, referenceBrowserOptions, REFERENCE_LAYOUT} from '../tools/capture/performance/reference_environment.mjs';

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

const webRenderer = 'ANGLE (NVIDIA, NVIDIA GeForce RTX 4090 (0x00002684) Direct3D11 vs_5_0 ps_5_0, D3D11)';
const driverVersion = '32.0.16.1742';
const cdpRenderer = webRenderer.replace(/\)$/, '-' + driverVersion + ')');

test('qualifies the observed Chromium D3D11 renderer pair with the exact PCI and driver',()=>{
  const primary = {...adapter,driverVersion};
  const device = {...fixture.device,devices:[primary],glRenderer:cdpRenderer};
  assert.equal(qualifyReference({...fixture,device,observed:{...fixture.observed,renderer:webRenderer}}).hardware,true);
});

test('rejects raw CDP adapter, backend and driver discrepancies despite a canonical renderer claim',()=>{
  const primary = {...adapter,driverVersion};
  const good = {...fixture.device,devices:[primary],glRenderer:webRenderer,cdpGlRenderer:cdpRenderer};
  const replacements = [
    {...good,cdpGlRenderer:cdpRenderer.replace('00002684','00002685')},
    {...good,cdpGlRenderer:cdpRenderer.replace('Direct3D11','Direct3D12')},
    {...good,cdpGlRenderer:cdpRenderer.replace(driverVersion,'1.2.3.4')},
    {...good,cdpGlRenderer:cdpRenderer.replace(driverVersion,'anything')},
    {...good,devices:[{...primary,driverVersion:'1.2.3.4'}]},
  ];
  for(const device of replacements)
    assert.equal(qualifyReference({...fixture,device,observed:{...fixture.observed,renderer:webRenderer}}).hardware,false);
});

test('reference Chromium requests a literal scale of one while software mode stays separate',()=>{
  assert.deepEqual(referenceBrowserOptions(false),{headless:false,args:['--force-device-scale-factor=1']});
  assert.deepEqual(referenceBrowserOptions(true),{headless:true,
    args:['--use-gl=angle','--use-angle=swiftshader','--enable-unsafe-swiftshader']});
  for(const dpr of [1.0000000521540642,1.01,1.25])
    assert.equal(qualifyReference({...fixture,observed:{...fixture.observed,dpr}}).viewport,false);
});
