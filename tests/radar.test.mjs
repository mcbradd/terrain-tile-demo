import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import {createRadar, radarGlow, RADAR_PERIOD, RADAR_FADE} from '../viewer/src/radar.js';

test('clockwise sweep bearings, fade and wraparound', () => {
  assert.equal(radarGlow(Math.PI / 2, 1, 0, 2000), 1);
  assert.equal(radarGlow(Math.PI / 2, -1, 0, 2000), 0);
  const age = RADAR_FADE / 2;
  assert.ok(Math.abs(radarGlow(Math.PI / 2 + age / RADAR_PERIOD * 2 * Math.PI, 1, 0, 3000) - 0.25) < 1e-10);
  assert.equal(radarGlow(Math.PI, 1, 0, 4000), 0);
  assert.equal(radarGlow(0, -1, -1, 0), 0);
  assert.ok(radarGlow(0.01, -0.01, -1, RADAR_PERIOD + 100) > 0.9);
});

test('toggle, hidden scene, reduced motion and asset replacement manage outline resources', () => {
  const preference={matches:false};
  globalThis.window={matchMedia:()=>preference};
  const parent=new THREE.Group();
  const uniforms={u_radarAngle:{value:0},u_radarEnabled:{value:0}};
  const radar=createRadar({parent,uniforms});
  const source=new THREE.InstancedMesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial(),2);
  parent.add(source);
  radar.tick(0,true,[source]);
  for(let t=100;t<=2000;t+=100)radar.tick(t,true,[source]);
  assert.equal(uniforms.u_radarAngle.value,Math.PI/2);
  assert.equal(radar.group.children.length,2);
  assert.equal(radar.group.children[0].geometry,source.geometry);
  radar.tick(2100,true,[],false);
  radar.tick(10000,true,[source]);
  assert.equal(uniforms.u_radarAngle.value,Math.PI/2);
  preference.matches=true;
  radar.tick(10100,true,[source]);
  assert.equal(uniforms.u_radarAngle.value,0);
  radar.tick(10200,true,[]);
  assert.equal(radar.group.children.length,0);
  radar.tick(10300,true,[source]);
  radar.tick(10400,false,[source]);
  assert.equal(radar.group.children.length,0);
  assert.equal(uniforms.u_radarEnabled.value,0);
  source.geometry.dispose();source.material.dispose();source.dispose();
  delete globalThis.window;
});
