import {button, element} from './components/controls.js';

const terrain = ['Terrain and provenance','The table uses public USGS elevation. The source disclosure identifies the grid, datum and units.', 'provenance'];
const generator = ['Portable generator','Inspect the authored prop, compare its LODs and see the same materials used in the scene.', 'generator'];
const validation = ['Validation and correction','Run the over-budget fixture, then check the released LOD against its triangle limit.', 'validation'];
const evidence = ['Evidence and limits','Read what the current artifact verifies and which device and display properties remain unmeasured.', 'evidence'];
const unity = ['Unity companion','Open the companion independently to compare the same terrain and portable assets.', 'unity'];
const revisions = ['Revision and checkout','Follow asset revision history alongside Perforce checkout, validation and merge evidence.', 'revision'];
const temporal = ['Replay and local state','Play the synthetic track or inspect a local replay using the simulated clock.', 'replay'];
const walkthrough = ['Walkthrough and transcript','Use the recording and transcript to revisit the workflow at your own pace.', 'video'];
const chapters = (entries, durations) => Object.freeze(entries.map(([name,detail,action],i) =>
  Object.freeze({name,detail,action,durationMs:durations[i]*1000})));

export const GUIDE_TRACKS = Object.freeze({
  carl:chapters([
    ['Context · A landscape with a limit','Welcome! I started with real USGS elevation and a question: how much terrain detail could I keep on a smaller device? Open the source record to see where this landscape came from.','provenance'],
    ['Actions · Choose a terrain budget','I compared the same landscape with the camera held still. Open Compare budgets, select Mobile AR, then apply that budget. Look along a ridge as the terrain settles. Which detail would you spend more triangles to keep?','budgets'],
    ['Actions · Protect the silhouette','I repaired the towable generator in Blender and kept its wheels, enclosure and forward hitch through all three LODs. Switch from LOD 0 to LOD 2 at the same angle. Can you still pick out the hitch as the mesh drops from 480 to 412 triangles?','generator'],
    ['Actions · Check the submitted file','I wired validation to the Perforce shelf so the artist and engineer could check the same bytes. Find changelist 5 in the recorded workflow. The artist’s working copy already differed from the submitted file.','shelf'],
    ['Result · A pass and a setback','In the Anza-Borrego Mobile AR reference, the terrain used 112,488 of 112,500 triangles. Modeled error reached 2.45 px against a 2 px target. In the recorded Perforce exercise, the bad shelf was blocked and the corrected shelf passed on the same change. Try the separate browser fixture to see a rejection yourself.','validation'],
    ['Learned · Review it at briefing size','My takeaway: budgets catch expensive geometry. A look at the intended size tells me whether a prop still reads. I would use both checks for art approval and measure the scene on the target device. The mobile figures here are design references.','generator'],
  ],[0,0,0,0,0,0]),
  overview:chapters([terrain,generator,validation,evidence],[8,7,8,7]),
  workflow:chapters([terrain,generator,validation,unity,revisions,temporal,evidence,walkthrough],[24,22,24,22,25,24,20,19]),
});

export function createGuideTimeline({
  now = () => performance.now(), schedule = (callback,delay) => setTimeout(callback,delay),
  clear = timer => clearTimeout(timer), change = () => {}, finish = () => {},
  tracks = GUIDE_TRACKS, autoAdvance = true,
} = {}) {
  let track;
  let index = 0;
  let playing = false;
  let remaining = 0;
  let started = 0;
  let timer;

  const read = () => ({track,index,playing,chapter:track ? tracks[track][index] : null,
    length:track ? tracks[track].length : 0,
    remainingMs:playing ? Math.max(0,remaining - (now() - started)) : remaining});

  function timeChapter() {
    clear(timer);
    if (!playing) return;
    started = now();
    timer = schedule(() => advance(1),remaining);
  }

  function stop(reason) {
    if (!track) return;
    clear(timer);
    track = undefined;
    playing = false;
    remaining = 0;
    change(read());
    finish(reason);
  }

  function advance(by) {
    if (!track) return;
    if (index + by >= tracks[track].length) return stop('finished');
    index = Math.max(0,index + by);
    remaining = tracks[track][index].durationMs;
    timeChapter();
    change(read());
  }

  return {read,
    start(value) {
      if (!Object.hasOwn(tracks,value)) return false;
      track = value;
      playing = autoAdvance && value !== 'carl';
      index = 0;
      advance(0);
      return true;
    },
    toggle() {
      if (!track) return;
      if (playing) remaining = read().remainingMs;
      playing = !playing;
      timeChapter();
      change(read());
    },
    back() {advance(-1);},
    next() {advance(1);},
    skip() {advance(1);},
    reset() {if (track) {index = 0; advance(0);}},
    stop,
    dispose() {clear(timer);},
  };
}

export function createGuide({getContext, capture, restore, runChapter, actions,onChapterChange,includeVideo = true,includeUnity = true,manual = false}) {
  let opened = false;
  let launch;
  let origin;
  let changedTask = false;
  let lastChapter;
  const entry = button(manual ? 'Quick guide' : 'Guide',() => {
    launch = entry;
    if (manual && !opened) {opened = true;start('carl');return;}
    if (manual) {stop('exit');return;}
    opened = !opened;
    draw(timeline.read());
    if (opened) (timeline.read().track ? heading : overview).focus();
  },{'aria-controls':'wb-guide-panel','aria-expanded':'false',class:'wb-button wb-guide-entry'});
  const heading = element('h2',{id:'wb-guide-heading',tabindex:'-1'},manual ? 'Quick guide' : 'Guide');
  const chapterTitle = manual ? element('h3',{class:'wb-guide-chapter',tabindex:'-1'}) : null;
  const summary = element('p',{class:'wb-muted'});
  const announce = element('p',{class:'wb-guide-note',role:'status'});
  const detail = element('p',{class:'wb-guide-detail'});
  const menu = element('div',{class:'wb-guide-actions'});
  const chapterActions = element('div',{class:'wb-guide-actions'});
  const transport = element('div',{class:'wb-guide-actions'});
  const overview = button('30-second overview',() => start('overview'),{variant:'primary'});
  const workflow = button(includeVideo && includeUnity ? '3-minute workflow' : 'Guided workflow',() => start('workflow'));
  const back = button('Back',() => perform(() => timeline.back()));
  const next = button('Next',() => perform(() => timeline.next()),manual ? {variant:'primary'} : {});
  const pause = button('Pause',() => timeline.toggle());
  const skip = button('Skip chapter',() => perform(() => timeline.skip()));
  const reset = button('Reset guide',() => perform(() => timeline.reset()));
  const exit = button('Exit guide',() => stop('exit'));
  const resumeReading = button('Continue tour',() => {
    region.classList.remove('wb-guide--compact');
    heading.focus();
  },{class:'wb-button wb-guide-continue'});
  const region = element('section',{id:'wb-guide-panel','aria-labelledby':heading.id,class:manual ? 'wb-guide wb-guide--manual wb-card' : 'wb-guide wb-card',hidden:true},
    element('div',{class:'wb-guide-head'},heading,exit),summary,chapterTitle ?? '',detail,menu,chapterActions,transport,announce,resumeReading);
  menu.append(overview,workflow);
  transport.append(back,next,...(manual ? [] : [pause,skip,reset]));
  const live = element('div',{class:'wb-visually-hidden',role:'status'});

  const tracks = {...GUIDE_TRACKS, workflow:GUIDE_TRACKS.workflow.filter(chapter =>
    (includeVideo || chapter.action !== 'video') && (includeUnity || chapter.action !== 'unity'))};
  if (manual) tracks.overview = chapters([
    ['Real terrain','See the elevation source and how I turned it into an interactive landscape.','provenance'],
    ['Real-time assets','Inspect the generator and compare how much geometry each level of detail uses.','generator'],
    ['Catch an export error','Compare a rejected export with the version that passes its triangle budget.','validation'],
    ['Inspect the evidence','See the current geometry and follow an asset correction through review and promotion.','evidence'],
  ],[8,7,8,7]);
  const timeline = createGuideTimeline({tracks,autoAdvance:!manual,change:draw,finish(reason) {
    opened = false;
    draw(timeline.read());
    const snapshot = origin;
    origin = null;
    if (snapshot && changedTask && reason !== 'place-change') restore(snapshot);
    if (reason !== 'place-change') (launch?.isConnected ? launch : entry).focus();
    live.textContent = reason === 'place-change' ? 'New place selected. Guide ended.' :
      reason === 'finished' ? 'Guide finished. Starting task restored.' : 'Guide closed.';
  }});

  function start(track) {
    origin = capture();
    changedTask = false;
    timeline.start(track);
    heading.focus();
  }

  function stop(reason) {
    if (timeline.read().track) timeline.stop(reason);
    else {
      opened = false;
      draw(timeline.read());
      entry.focus();
    }
  }

  function perform(action) {
    action();
    if (opened) {
      if (chapterTitle) chapterTitle.focus();
      else heading.focus();
    }
  }

  function draw({chapter,index,length,playing,track}) {
    region.hidden = !opened;
    entry.setAttribute('aria-expanded',String(opened));
    menu.hidden = Boolean(track);
    transport.hidden = !track;
    if (manual) {
      chapterTitle.textContent = chapter?.name ?? '';
      back.disabled = index === 0;
      next.textContent = index === length - 1 ? 'Finish' : 'Next';
    } else heading.textContent = chapter?.name ?? 'Guide';
    summary.textContent = chapter ? `${manual ? 'Step' : 'Chapter'} ${index + 1} of ${length}` : 'Choose a guided walkthrough.';
    announce.textContent = !manual && track ? (playing ? 'Playing' : 'Paused') : '';
    detail.textContent = chapter?.detail ?? '';
    back.disabled = index === 0;
    next.textContent = index === length - 1 ? 'Finish' : 'Next';
    pause.textContent = playing ? 'Pause' : 'Resume';
    if (chapter === lastChapter) return;
    region.classList.remove('wb-guide--compact');
    lastChapter = chapter;
    onChapterChange?.();
    chapterActions.replaceChildren(...(chapter ? actions(chapter.action,getContext()).map(action => {
      if (action.href) {
        const link = element('a',{href:action.href,target:'_blank',rel:'noopener'},action.label + ' (new tab)');
        link.addEventListener('click',() => {if (timeline.read().playing) timeline.toggle();});
        return link;
      }
      if (action.unavailable) return element('p',{class:'wb-muted'},action.unavailable);
      return button(action.label,() => {
        if (timeline.read().playing) timeline.toggle();
        changedTask = runChapter(chapter.action,action.value) === true || changedTask;
        if (track === 'carl' && region.closest('.wb-shell')?.dataset.layout === 'phone') {
          region.classList.add('wb-guide--compact');
          resumeReading.focus({preventScroll:true});
        }

      },{'data-chapter-action':action.value});
    }) : []));
  }

  return {entry,region,live,focusAction(value) {
    const current = timeline.read();
    if (!current.track) return;
    opened = true;
    region.classList.remove('wb-guide--compact');
    draw(current);
    const target = [...chapterActions.querySelectorAll('button')].find(control => control.dataset.chapterAction === value);
    (target ?? heading).focus();
  },startOverview(trigger,track = 'overview') {
    opened = true;
    launch = trigger;
    if (!timeline.read().track) start(track);
    else {draw(timeline.read());heading.focus();}
  },close() {if (opened) {stop('exit');return true;} return false;}, update() {
    if (origin && getContext().aoi !== origin.aoi) stop('place-change');
  }, dispose:timeline.dispose};
}
