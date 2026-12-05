import {advanceReplayClock, MAX_REPLAY_BYTES, STALE_AFTER_MS, replaceReplay, replayAt, replayPosition} from '../../replay.js';
import {button, element, selectField, status} from '../components/controls.js';

const trackKey = event => JSON.stringify([event.sourceId, event.entityId]);

export function createReplayPanel(onFrame, {embedded = false} = {}) {
  let context;
  let contextKey = null;
  let synthetic;
  let imported = false;
  let dataset;
  let timer;
  let lastTick;
  let fileRevision = 0;
  let selected = '';
  let trackChoices = '';
  let clock = {timeMs: 0, playing: false, speed: 1};
  let range = {start: 0, end: 0};
  const play = button('Play', () => {
    if (!clock.playing && clock.timeMs >= range.end) clock.timeMs = range.start;
    setPlaying(!clock.playing);
  });
  const seek = element('input', {type: 'range', min: 0, max: 0, step: 1});
  const time = element('output', {class: 'wb-muted'});
  const track = selectField('Replay track', [], '', id => { selected = id; update(); });
  const speed = selectField('Playback speed', [['0.5', '0.5x'], ['1', '1x'], ['2', '2x'], ['10', '10x'], ['60', '60x']], '1', value => {
    clock = {...clock, speed: Number(value)};
    update();
  });
  const file = element('input', {type: 'file', accept: '.json,application/json'});
  const description = element('p', {class: 'wb-muted'});
  const freshness = element('p', {class: 'wb-muted'});
  const eventSource = element('dd',{class:'wb-full-hash'});
  const eventTime = element('time',{class:'wb-full-hash'});
  const retained = element('dl',{class:'wb-facts','aria-label':'Retained replay event',hidden:true},
    element('dt',{},'Event source'),eventSource,element('dt',{},'Last update (UTC)'),element('dd',{},eventTime));
  const threshold = element('p',{class:'wb-muted',hidden:true},'Updates become stale after ' + STALE_AFTER_MS / 1000 + ' simulated seconds.');
  const result = element('div', {role: 'status'});
  const panel = element(embedded ? 'section' : 'details',
    {class:embedded ? 'wb-replay-controls' : 'wb-disclosure wb-detail-tool', 'data-wb-replay':true, 'aria-label':'Replay controls'},
    ...(embedded ? [] : [element('summary', {}, 'Replay')]),
    element('div', {class: 'wb-tool-content'}, description,
      element('label', {class: 'wb-field'}, element('span', {}, 'Import local replay'), file), result,
      element('div', {class: 'wb-tool-group'}, play, speed.element),
      element('label', {class: 'wb-field'}, element('span', {}, 'Simulated time'), seek),time,track.element,freshness,threshold,retained));

  function setPlaying(playing) {
    clock = {...clock, playing};
    window.clearTimeout(timer);
    timer = undefined;
    if (playing) lastTick = performance.now();
    update();
    if (clock.playing && timer === undefined) timer = window.setTimeout(tick, synthetic && !imported ? 16 : 100);
  }

  function tick() {
    const activeTimer = timer;
    const next = performance.now();
    clock = advanceReplayClock(clock, next - lastTick);
    lastTick = next;
    if (clock.timeMs >= range.end) {
      clock.timeMs = range.end;
      setPlaying(false);
      return;
    }
    update();
    // Smooth the synthetic demo at animation cadence; retain the slower event-log readout.
    if (timer === activeTimer) timer = window.setTimeout(tick, synthetic && !imported ? 16 : 100);
  }

  function replace(next, isImported, preserveClock = false) {
    dataset = next;
    imported = isImported;
    range = {start: 0, end: 0};
    if (dataset?.events.length) {
      const times = dataset.events.map(event => event.timeMs);
      range = {start: Math.min(...times), end: Math.max(...times) + 60000};
    }
    clock.timeMs = preserveClock ? Math.min(range.end, Math.max(range.start, clock.timeMs)) : range.start;
    if (!preserveClock) selected = '';
    seek.max = String(range.end - range.start);
    setPlaying(preserveClock && clock.playing && clock.timeMs < range.end);
  }

  function update() {
    file.disabled = !context;
    const enabled = Boolean(dataset?.events.length);
    play.disabled = speed.select.disabled = seek.disabled = !enabled;
    play.textContent = clock.playing ? 'Pause' : 'Play';
    description.textContent = imported ? 'Local replay · available only in this page' :
      synthetic ? 'Synthetic demo: smooth movement between recorded fixes. Choose 60x for a faster tour.' : context ? 'Choose a local JSON replay for this place.' : 'Replay is unavailable for this place.';
    seek.value = String(Math.floor(clock.timeMs - range.start));
    const stamp = enabled ? new Date(Math.floor(clock.timeMs / 1000) * 1000).toISOString() : '';
    const readout = `${clock.playing ? 'Playing' : 'Paused'} - ${stamp}`;
    if (time.textContent !== readout) time.textContent = readout;
    const tracks = enabled ? replayAt(dataset, clock.timeMs) : [];
    const options = tracks.map(event => [trackKey(event), event.payload.label || event.entityId]);
    const nextChoices = JSON.stringify(options);
    if (trackChoices !== nextChoices) {
      trackChoices = nextChoices;
      track.select.replaceChildren(...options.map(([value, label]) => element('option', {value}, label)));
    }
    track.select.disabled = options.length === 0;
    if (!options.some(([id]) => id === selected)) selected = options[0]?.[0] ?? '';
    track.select.value = selected;
    const active = tracks.find(event => trackKey(event) === selected);
    const age = active ? Math.floor(active.ageMs / 1000) : null;
    const detail = active ? `Track ${active.freshness} · ${age} simulated s since update${active.late ? ' · late event' : ''}` :
      enabled ? 'No track at this simulated time.' : '';
    if (freshness.textContent !== detail) freshness.textContent = detail;
    threshold.hidden = !enabled;
    retained.hidden = !active;
    const sourceId = active?.sourceId ?? '';
    if (eventSource.textContent !== sourceId) eventSource.textContent = sourceId;
    const utc = active ? new Date(active.timeMs).toISOString() : '';
    if (eventTime.textContent !== utc) {
      eventTime.textContent = utc;
      if (utc) eventTime.dateTime = utc;
      else eventTime.removeAttribute('datetime');
    }
    onFrame({kind: imported ? 'local' : synthetic ? 'synthetic' : 'unavailable',
      clock: {...clock}, tracks, selected: active ?? null,
      position:replayPosition(dataset, active, clock.timeMs, Boolean(synthetic && !imported))});
  }

  seek.addEventListener('input', () => { clock.timeMs = range.start + Number(seek.value); update(); });
  file.addEventListener('change', async () => {
    const picked = file.files[0];
    file.value = '';
    if (!picked || !context) return;
    const revision = ++fileRevision;
    if (picked.size > MAX_REPLAY_BYTES) {
      result.replaceChildren(status('failure', 'Import rejected', 'file: exceeds 1 MiB'));
      return;
    }
    try {
      const text = await picked.text();
      if (revision !== fileRevision) return;
      const replacement = replaceReplay(dataset, text, context);
      if (replacement.error) result.replaceChildren(status('failure', 'Import rejected', replacement.error.message));
      else {
        result.replaceChildren(status('success', 'Local replay loaded'));
        replace(replacement.dataset, true);
      }
    } catch {
      if (revision === fileRevision) result.replaceChildren(status('failure', 'Import rejected', 'file: could not read contents'));
    }
  });

  return {element: panel, updateContext(next, nextSynthetic) {
    const identity = next && JSON.stringify([next.aoiId, next.crs, next.verticalDatum, next.bounds]);
    if (!next || !nextSynthetic || nextSynthetic.aoiId !== next.aoiId || nextSynthetic.crs !== next.crs ||
        nextSynthetic.verticalDatum !== next.verticalDatum || !Array.isArray(nextSynthetic.events)) nextSynthetic = undefined;
    if (identity === contextKey && nextSynthetic === synthetic) return;
    const sameContext = identity === contextKey;
    context = next;
    contextKey = identity;
    synthetic = nextSynthetic;
    if (sameContext && imported) return;
    ++fileRevision;
    result.replaceChildren();
    replace(synthetic, false, Boolean(sameContext && dataset && synthetic));
  }, dispose() {
    ++fileRevision;
    clock = {...clock, playing:false};
    window.clearTimeout(timer);
    timer = undefined;
  }};
}
