// Guided tour (SPEC 13.7). One timeline of four 5 s steps. Any pointer or key input cancels it.
import { viewer, setProfile, setLook, setDebug, profilesBySize, profileLabel } from './main.js';
import { DEFAULT_VIEW, orbitPosition } from './camera.js';
import * as THREE from 'three';

export const STEP_S = 5;
export const TOUR_S = 20;
const ORBIT_DEG = 25;
const STEPS = TOUR_S / STEP_S;

// Presenter mode, `?present=1` (D-27): no debug controls, and the arrow keys step the tour instead of a timer.
export function presentMode() {
  return new URLSearchParams(location.search).get('present') === '1';
}

export function tourEnabled() {
  const q = new URLSearchParams(location.search);
  if (q.get('tour') === '0' || q.get('bench') === '1' || q.get('probe') === '1' || presentMode()) return false;
  return !window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

// hooks: { begin(), end(), caption(text | null) }. Returns { play, cancel, next, prev, active }.
// next and prev step the tour by hand (presenter mode): each step holds until the next key.
export function createTour(hooks) {
  let run = null;
  const events = ['pointerdown', 'keydown', 'wheel', 'touchstart'];

  function stop() {
    if (!run) return;
    const { initial, switching } = run;
    cancelAnimationFrame(run.raf);
    for (const e of events) window.removeEventListener(e, cancel, true);
    run = null;
    delete document.body.dataset.tourStep;
    viewer.controls.enabled = true;
    // At the end the initial profile and look are restored (13.7).
    setDebug('none');
    setLook(initial.look);
    const back = () => (viewer.profile !== initial.profile ? setProfile(initial.profile) : null);
    if (switching) switching.then(back).then(hooks.end, hooks.end);
    else if (viewer.profile !== initial.profile) setProfile(initial.profile).then(hooks.end, hooks.end);
    else hooks.end();
    hooks.caption(null);
  }

  let lastCancel = null; // the input event that ended the tour, so a key press is not also a shortcut
  function cancel(e) {
    // By hand, only the pointer, a wheel turn, or Escape ends the tour; the arrow keys are the controls.
    if (run && run.manual && e.type === 'keydown' && e.key !== 'Escape') return;
    lastCancel = e;
    stop();
  }

  // The state of each step is absolute, so a step can be reached from either side. In the timed tour it is the
  // same sequence of changes as before: step 2 switches profile, step 3 turns the debug views off and sets additive.
  function enter(step) {
    const { initial } = run;
    const order = profilesBySize();
    const other = initial.profile === order[0] ? order[order.length - 1] : order[0];
    const tile = viewer.tile;
    const at = step >= 2 ? other : initial.profile;
    if (run.profile !== at) {
      run.profile = at;
      run.switching = (run.switching || Promise.resolve()).then(() => setProfile(at)).then(hooks.sync);
    }
    setDebug(step === 1 || step === 2 ? 'both' : 'none');
    setLook(step === 3 ? 'additive' : initial.look);
    if (step === 0) hooks.caption(`10.24 km of ${tile.name} from public USGS elevation data`);
    if (step === 1) hooks.caption('Geometry is chosen per hardware profile by measured error');
    if (step === 2) {
      const p = tile.profiles[other];
      hooks.caption(`${profileLabel(other)} budget: ${p.terrain_tris.toLocaleString('en-US')} triangles, `
        + `${p.error_px_nominal.toFixed(1)} px of terrain error`);
    }
    if (step === 3) hooks.caption('Preview for see-through displays: black adds no light');
    hooks.sync();
    document.body.dataset.tourStep = String(step); // observable step state for tests; set with the caption
  }

  function goto(step, now = performance.now()) {
    if (step < 0 || step >= STEPS) {
      stop();
      return;
    }
    run.step = step;
    run.stepT0 = now;
    enter(step);
  }

  function tick(now) {
    if (!run) return;
    if (run.manual) {
      const t = (now - run.stepT0) / 1000; // the orbit plays in step 0 and then holds
      const az = DEFAULT_VIEW.azimuthDeg + ORBIT_DEG * (run.step === 0 ? Math.min(t / STEP_S, 1) : 1);
      viewer.camera.position.copy(orbitPosition(new THREE.Vector3(...DEFAULT_VIEW.target), DEFAULT_VIEW.distance,
        DEFAULT_VIEW.elevationDeg, az));
      run.raf = requestAnimationFrame(tick);
      return;
    }
    const t = (now - run.t0) / 1000;
    if (t >= TOUR_S) {
      stop();
      return;
    }
    const step = Math.floor(t / STEP_S);
    if (step !== run.step) goto(step, now);
    const az = DEFAULT_VIEW.azimuthDeg + ORBIT_DEG * Math.min(t, STEP_S) / STEP_S;
    viewer.camera.position.copy(orbitPosition(new THREE.Vector3(...DEFAULT_VIEW.target), DEFAULT_VIEW.distance,
      DEFAULT_VIEW.elevationDeg, az));
    run.raf = requestAnimationFrame(tick);
  }

  function play(manual = false) {
    if (run || !viewer.tile || viewer.fallback) return;
    run = { initial: { profile: viewer.profile, look: viewer.look }, profile: viewer.profile, switching: null,
      manual, step: -1, t0: performance.now(), stepT0: 0, raf: 0 };
    hooks.begin();
    viewer.controls.enabled = false;
    viewer.resetCamera();
    for (const e of events) window.addEventListener(e, cancel, true);
    run.raf = requestAnimationFrame(tick);
  }

  // Presenter mode: the first next starts the tour at step 0, and a next past the last step or a prev before the
  // first ends it and restores the initial profile and look.
  function next() {
    if (!run) {
      play(true);
      if (run) goto(0);
    } else if (run.manual) goto(run.step + 1);
  }

  function prev() {
    if (run && run.manual) goto(run.step - 1);
  }

  return { play: () => play(false), next, prev, cancel, get active() { return run !== null; },
    endedBy: (e) => e === lastCancel };
}
