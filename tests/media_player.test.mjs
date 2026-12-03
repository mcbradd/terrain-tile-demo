import test from 'node:test';
import assert from 'node:assert/strict';
import {safeReturn,validateMedia} from '../viewer/src/media/player.js';
const id='a'.repeat(64);
const capture={schema:1,content_id:id,codec:'h264',width:1920,height:1080,duration_seconds:5,
  files:Object.fromEntries(['walkthrough.mp4','captions.vtt','poster.jpg','transcript.html','chapters.json'].map(n=>['media/'+n,id]))};
const chapters={schema:1,content_id:id,chapters:[{id:'intro',title:'Introduction',start:0,end:5}]};
test('requires exact current content and bounded chapter map',()=>{
  assert.equal(validateMedia(capture,chapters,id).chapters.length,1);
  assert.throws(()=>validateMedia(capture,chapters,'b'.repeat(64)));
  assert.throws(()=>validateMedia(capture,{...chapters,chapters:[...chapters.chapters,...chapters.chapters]},id));
  assert.throws(()=>validateMedia(capture,{...chapters,chapters:[{id:'a',title:'Bad',start:0,end:6}]},id));
});
test('return navigation stays within the project and avoids player loop',()=>{
  const base='https://example.com/demo/';
  assert.equal(safeReturn(base,'https://other.test/'),base+'report/');
  assert.equal(safeReturn(base,'/different/'),base+'report/');
  assert.equal(safeReturn(base,'walkthrough/?return=x'),base+'report/');
  assert.equal(safeReturn(base,'?aoi=anza_borrego_01'),base+'?aoi=anza_borrego_01');
});
