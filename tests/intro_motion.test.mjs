import test from 'node:test';
import assert from 'node:assert/strict';
import {MeshStandardMaterial, RawShaderMaterial, NoBlending} from 'three';
import {createIntroMotion, fadeMaterial} from '../viewer/src/intro_motion.js';

test('location intro rises once, staggers features and admits late entities', () => {
  const intro = createIntroMotion();
  intro.begin('first');
  assert.equal(intro.tick(100).rise,0);
  assert.ok(intro.tick(800).footprint > 0);
  assert.equal(intro.tick(1000).rise,0);
  const rising = intro.tick(1650);
  assert.ok(rising.rise > 0 && rising.rise < 1);
  assert.equal(rising.feature(0),0);
  const features = intro.tick(2650);
  assert.equal(features.rise,1);
  assert.ok(features.feature(1) > features.feature(0));
  assert.equal(intro.begin('first'),false);
  intro.tick(7500);
  intro.entitiesReady();
  assert.equal(intro.tick(7500).entity(0,3),0);
  const entities = intro.tick(7700);
  assert.ok(entities.entity(0,3) > entities.entity(1,3));
  assert.equal(intro.tick(9700).entity(2,3),1);
  intro.begin('second');
  assert.equal(intro.tick(7100).rise,0);
});

test('idle rotation is time-based, pauses offscreen, stops on input, restarts for a new place', () => {
  const intro = createIntroMotion();
  intro.begin('first'); intro.tick(0);
  assert.ok(Math.abs(intro.tick(60000).angle - Math.PI*2) < 1e-12);
  assert.equal(intro.tick(61000,{visible:false}).angle,0);
  assert.equal(intro.tick(90000).angle,0);
  intro.stop();
  assert.equal(intro.tick(91000).angle,0);
  intro.begin('second'); intro.tick(92000);
  assert.ok(intro.tick(93000).angle > 0);
  const reduced = intro.tick(94000,{reducedMotion:true});
  assert.equal(reduced.rise,1);
  assert.equal(reduced.entity(0,3),1);
  assert.equal(reduced.angle,0);
});

test('feature fades restore material opacity and render flags without replacing textures', () => {
  for (const material of [new MeshStandardMaterial({opacity:.8}),new RawShaderMaterial({
    fragmentShader:'precision highp float; out vec4 fragColor; void main() { fragColor = vec4(1.0); }',
    blending:NoBlending,
  })]) {
    const blending = material.blending;
    fadeMaterial(material,0);
    assert.equal(material.transparent,true);
    assert.equal(material.depthWrite,false);
    if (material.isRawShaderMaterial) assert.equal(material.uniforms.u_introAlpha.value,0);
    else assert.equal(material.opacity,0);
    fadeMaterial(material,1);
    assert.equal(material.transparent,false);
    assert.equal(material.depthWrite,true);
    assert.equal(material.blending,blending);
    if (!material.isRawShaderMaterial) assert.equal(material.opacity,.8);
  }
});
