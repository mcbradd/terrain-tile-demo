import assert from 'node:assert/strict';
import test from 'node:test';
import {compactCapture, restoreCapture} from '../tools/capture/performance/archive.mjs';

const raw = {trace: {frames: []}, samples: Array.from({length: 600}, (_, i) => ({
  frameId: i + 1, timestampMs: i * 16.667, resources: {textures: Array.from({length: 18}, (_, j) => ({
    id: 'texture-' + j, width: 1024, height: 1024, format: 'R8', mips: 1,
  }))}, context: {aoi: i < 300 ? 'anza_borrego_01' : 'st_helens_01'}, whole: {draws: 12}, camera: null,
}))};

test('frame dictionary retains every observation and reduces a typical resource trace', () => {
  const encoded = JSON.stringify(compactCapture(raw));
  assert(encoded.length < JSON.stringify(raw).length / 4);
  assert.deepEqual(restoreCapture(JSON.parse(encoded)), raw);
  assert.deepEqual(restoreCapture(raw), raw);
});

test('unknown dictionary formats and out-of-range references are rejected', () => {
  const archive = compactCapture(raw);
  archive.samples.records[0].resources = 1;
  assert.throws(() => restoreCapture(archive), /dictionary index/);
  archive.samples.records[0].resources = 0;
  archive.samples.records[0].frameId = 1000;
  assert.throws(() => restoreCapture(archive), /capture digest/);
  archive.samples.format = 'unknown';
  assert.throws(() => restoreCapture(archive), /archive format/);
});
