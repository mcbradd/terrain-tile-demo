import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createGuideTimeline,GUIDE_TRACKS} from '../viewer/src/ui/guide.js';

function clockFixture() {
  let time = 0;
  let nextId = 0;
  const queued = new Map();
  const changes = [];
  const finishes = [];
  const timeline = createGuideTimeline({now:()=>time,
    schedule(callback,delay) {queued.set(++nextId,{callback,at:time+delay});return nextId;},
    clear:token => queued.delete(token),change:state => changes.push(state),finish:reason => finishes.push(reason),
  });
  function advance(by) {
    const stop = time + by;
    for (;;) {
      const first = [...queued.entries()].sort((a,b) => a[1].at-b[1].at)[0];
      if (!first || first[1].at > stop) break;
      queued.delete(first[0]);
      time = first[1].at;
      first[1].callback();
    }
    time = stop;
  }
  return {timeline,advance,changes,finishes};
}

test('guide tracks start only with user choice and run for exact durations', () => {
  const totals = Object.values(GUIDE_TRACKS).map(track => track.reduce((sum,chapter) => sum+chapter.durationMs,0));
  assert.deepEqual(totals,[0,30000,180000]);
  const {timeline,advance,changes,finishes} = clockFixture();
  advance(120000);
  assert.equal(timeline.read().chapter,null);
  assert.equal(timeline.start('unknown'),false);
  timeline.start('overview');
  advance(29999);
  assert.equal(timeline.read().chapter.name,'Evidence and limits');
  advance(1);
  assert.equal(timeline.read().chapter,null);
  assert.deepEqual(finishes,['finished']);
  assert.equal(changes.filter(change => change.chapter).length,4);
});

test('pause preserves remaining time, skip and reset work, and place changes stop', () => {
  const {timeline,advance,finishes} = clockFixture();
  timeline.start('workflow');
  advance(1200);
  timeline.toggle();
  assert.equal(timeline.read().remainingMs,22800);
  advance(30000);
  assert.equal(timeline.read().chapter.name,'Terrain and provenance');
  timeline.toggle();
  advance(22799);
  assert.equal(timeline.read().chapter.name,'Terrain and provenance');
  advance(1);
  assert.equal(timeline.read().chapter.name,'Portable generator');
  timeline.skip();
  assert.equal(timeline.read().chapter.name,'Validation and correction');
  timeline.back();
  assert.equal(timeline.read().chapter.name,'Portable generator');
  timeline.reset();
  assert.equal(timeline.read().chapter.name,'Terrain and provenance');
  timeline.stop('place-change');
  advance(200000);
  assert.deepEqual(finishes,['place-change']);
});
