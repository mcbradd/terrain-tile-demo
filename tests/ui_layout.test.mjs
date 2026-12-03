import assert from 'node:assert/strict';
import {test} from 'node:test';
import {fitProjectedBounds, sceneLayout, unobscuredSceneRect} from '../viewer/src/ui/scene/layout.js';

test('resolves overlapping width, height and immersive layout conditions in order', () => {
  for (const [width, height, layout, detail] of [[719, 720, 'phone', 'sheet'], [720, 720, 'medium', 'sheet'],
    [1199, 720, 'medium', 'sheet'], [1200, 719, 'medium', 'sheet'], [1200, 720, 'wide', 'dock'],
    [1440, 480, 'medium', 'focused'], [1440, 481, 'medium', 'sheet'], [320, 480, 'phone', 'focused'],
    [844, 390, 'medium', 'focused'], [320, 568, 'phone', 'sheet']]) {
    const result = sceneLayout({width, height});
    assert.equal(result.layoutClass, layout, `${width}×${height}`);
    assert.equal(result.detail, detail, `${width}×${height}`);
  }
  for (const actualSessionBlend of ['opaque', 'alpha-blend', 'additive']) {
    assert.equal(sceneLayout({width: 320, height: 200, actualSessionBlend}).layoutClass, 'spatial');
  }
});

test('coarse input keeps comfortable targets independent of width, budget or display preview', () => {
  const opts = {width: 1440, height: 900, densityPreference: 'compact', contentProfile: 'mobile_ar', displayPreview: 'optical-additive'};
  assert.equal(sceneLayout({...opts, inputCapabilities: {coarsePointer: true}}).density, 'comfortable');
  assert.equal(sceneLayout({...opts, inputCapabilities: {touch: true, finePointer: true}}).density, 'comfortable');
  const fine = sceneLayout({...opts, width: 768, inputCapabilities: {finePointer: true}});
  assert.equal(fine.density, 'compact');
  assert.equal(fine.layoutClass, 'medium');
  assert.equal(sceneLayout({...opts, densityPreference: 'comfortable'}).density, 'comfortable');
});

test('projected bounds fit the available rectangle with real CSS pixel margins', () => {
  const terrain = [{x: -3.2, y: 2}, {x: 1.7, y: -1.8}, {x: 2.8, y: 1.6}];
  for (const [width, height] of [[1120, 700], [320, 420], [844, 186]]) {
    const fit = fitProjectedBounds(terrain, width, height);
    assert.ok(fit);
    for (const {x, y} of terrain) {
      assert.ok(x * fit.scale + fit.x >= 24 - 1e-8 && x * fit.scale + fit.x <= width - 24 + 1e-8);
      assert.ok(y * fit.scale + fit.y >= 24 - 1e-8 && y * fit.scale + fit.y <= height - 24 + 1e-8);
    }
  }
  assert.equal(fitProjectedBounds(terrain, 30, 40), null);
  assert.equal(fitProjectedBounds([{x: NaN, y: 0}], 300, 300), null);
});

test('fits the largest remaining canvas rectangle around an open sheet', () => {
  const canvas = {left: 0, top: 60, width: 400, height: 480, dpr: 2};
  assert.deepEqual(unobscuredSceneRect(canvas, {left: 0, right: 400, top: 320, bottom: 550}), {...canvas, height: 260});
  assert.deepEqual(unobscuredSceneRect(canvas, {left: 280, right: 410, top: 140, bottom: 530}), {...canvas, width: 280});
  assert.equal(unobscuredSceneRect(canvas, {left: 480, right: 600, top: 320, bottom: 420}), canvas);
});
