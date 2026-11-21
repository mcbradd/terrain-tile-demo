// Bench mode, `?bench=1` (SPEC 13.8). For each profile: load, wait 60 frames, orbit 600 frames at 0.6 degrees of
// azimuth per frame from the default view. Triangles and draw calls come from main.js `sceneInfo`, which it reads
// after the scene pass and before the composite pass (renderer.info.autoReset is false).
// The result shape is the one SCN-04 and PERF-01 read (Decision D-07). Device measurement (D-27) only adds optional
// fields: `device_label`, `gpu_timer`, per profile `frame_ms_p99`, `frame_ms_max`, `gpu_ms_*`, and with
// `?sustain=<seconds>` a `sustained` block of percentiles per window (`?window=<seconds>`, default 30).
import * as THREE from 'three';
import { viewer, setProfile, setLook, setDebug, setGroundDisc, measureOverdraw, PROFILE_LOOK, profileOrder }
  from './main.js';
import { DEFAULT_VIEW, orbitPosition } from './camera.js';

// Every profile of tile.json, in HUD order (D-27).
const benchProfiles = () => profileOrder();
const lookOf = (name) => PROFILE_LOOK[name] ?? 'opaque';
const WINDOW_S = 30;
const WAIT_FRAMES = 60;
const ORBIT_FRAMES = 600;
const DEG_PER_FRAME = 0.6;

const round = (x) => Math.round(x * 1e6) / 1e6;

let gpu = null; // the GPU timer of createGpuTimer, or null where the browser does not expose one

function nextFrame() {
  return new Promise((resolve) => {
    viewer.onFrame = () => {
      viewer.onFrame = null;
      const now = performance.now();
      if (gpu) gpu.poll(now);
      resolve(now);
    };
  });
}

// GPU time of the two passes per frame through EXT_disjoint_timer_query_webgl2. Results arrive a few frames late, so
// each is stamped with the time it was read. A disjoint event discards the pending samples.
export function createGpuTimer(gl) {
  const ext = gl.getExtension('EXT_disjoint_timer_query_webgl2');
  if (!ext) return null;
  const pending = [];
  const timer = { samples: [], discarded: 0,
    begin() { const q = gl.createQuery(); gl.beginQuery(ext.TIME_ELAPSED_EXT, q); pending.push(q); },
    end() { gl.endQuery(ext.TIME_ELAPSED_EXT); },
    poll(now) {
      const disjoint = gl.getParameter(ext.GPU_DISJOINT_EXT);
      while (pending.length) {
        const q = pending[0];
        if (!gl.getQueryParameter(q, gl.QUERY_RESULT_AVAILABLE)) break;
        pending.shift();
        if (disjoint) timer.discarded += 1;
        else timer.samples.push({ t: now, ms: gl.getQueryParameter(q, gl.QUERY_RESULT) / 1e6 });
        gl.deleteQuery(q);
      }
    } };
  return timer;
}

export function percentile(sorted, p) {
  const i = (sorted.length - 1) * p;
  const lo = Math.floor(i);
  const hi = Math.ceil(i);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (i - lo);
}

// Frame times in ms to the per-profile statistics of 13.8.
export function frameStats(times) {
  const sorted = [...times].sort((a, b) => a - b);
  const p50 = percentile(sorted, 0.5);
  const long = times.filter((t) => t > 1.5 * p50).length;
  return { frame_ms_p50: round(p50), frame_ms_p95: round(percentile(sorted, 0.95)),
    frame_ms_p99: round(percentile(sorted, 0.99)), frame_ms_max: round(sorted[sorted.length - 1]),
    frac_longer_than_1p5_median: round(long / times.length), frames: times.length };
}

// GPU milliseconds to optional percentile fields; empty when no sample was read.
export function gpuStats(ms) {
  if (!ms.length) return {};
  const sorted = [...ms].sort((a, b) => a - b);
  return { gpu_ms_p50: round(percentile(sorted, 0.5)), gpu_ms_p95: round(percentile(sorted, 0.95)),
    gpu_samples: ms.length };
}

// Frame samples `{ t, ms }` (seconds since the start of the run) and GPU samples to one record per window, so a
// slow drift shows as a trend across records. A window with no frame is left out.
export function windowStats(frames, gpuSamples, windowS) {
  const out = [];
  const last = frames.length ? frames[frames.length - 1].t : 0;
  for (let w = 0; w * windowS <= last; w++) {
    const [a, b] = [w * windowS, (w + 1) * windowS];
    const f = frames.filter((x) => x.t >= a && x.t < b).map((x) => x.ms);
    if (!f.length) continue;
    const { frames: n, ...rest } = frameStats(f);
    out.push({ t_start_s: a, frames: n, ...rest, ...gpuStats(gpuSamples.filter((x) => x.t >= a && x.t < b).map((x) => x.ms)) });
  }
  return out;
}

// A label for a measured device from the WebGL renderer string and the user agent: `<gpu> | <browser> <major> on <os>`.
// Neither string carries a user or machine name; the label keeps only these two parts of them.
export function deviceLabel(gpuString, ua) {
  const browser = /Edg\/(\d+)/.exec(ua) ? ['Edge', RegExp.$1] : /Firefox\/(\d+)/.exec(ua) ? ['Firefox', RegExp.$1]
    : /Chrome\/(\d+)/.exec(ua) ? ['Chrome', RegExp.$1] : /Version\/(\d+).*Safari/.exec(ua) ? ['Safari', RegExp.$1]
      : ['browser', ''];
  const os = /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iOS' : /Windows/.test(ua) ? 'Windows'
    : /Mac OS X/.test(ua) ? 'macOS' : /Linux|CrOS/.test(ua) ? 'Linux' : 'unknown OS';
  return `${gpuString || 'GPU string not exposed'} | ${`${browser[0]} ${browser[1]}`.trim()} on ${os}`;
}

function gpuString() {
  const gl = viewer.renderer.getContext();
  const ext = gl.getExtension('WEBGL_debug_renderer_info');
  return ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : null;
}

export async function runBench() {
  await viewer.ready;
  setGroundDisc(false);
  setDebug('none');
  viewer.controls.enabled = false;
  const target = new THREE.Vector3(...DEFAULT_VIEW.target);
  const size = viewer.renderer.getDrawingBufferSize(new THREE.Vector2());
  const q = new URLSearchParams(location.search);
  const device = viewer.profile; // the profile this device chose on load, used for the sustained run
  gpu = createGpuTimer(viewer.renderer.getContext());
  viewer.gpuTimer = gpu;
  const result = { user_agent: navigator.userAgent, gpu: gpuString(), canvas: { width: size.x, height: size.y },
    pixel_ratio: viewer.renderer.getPixelRatio(), device_label: deviceLabel(gpuString(), navigator.userAgent),
    gpu_timer: gpu ? 'EXT_disjoint_timer_query_webgl2' : 'unavailable', profiles: {} };
  const overdraw = {};
  for (const name of benchProfiles()) {
    await setProfile(name);
    setLook(lookOf(name));
    viewer.resetCamera();
    for (let i = 0; i < WAIT_FRAMES; i++) await nextFrame();
    overdraw[name] = measureOverdraw(); // P1.3, at the default view before the orbit
    const times = [];
    let last = await nextFrame();
    let live = null;
    if (gpu) gpu.samples.length = 0;
    for (let i = 0; i < ORBIT_FRAMES; i++) {
      viewer.camera.position.copy(orbitPosition(target, DEFAULT_VIEW.distance, DEFAULT_VIEW.elevationDeg,
        DEFAULT_VIEW.azimuthDeg + DEG_PER_FRAME * i));
      const now = await nextFrame();
      times.push(now - last);
      last = now;
      if (i === 0) live = { live_tris: viewer.sceneInfo.triangles, live_draws: viewer.sceneInfo.calls };
    }
    result.profiles[name] = { ...live, ...frameStats(times), ...(gpu ? gpuStats(gpu.samples.map((x) => x.ms)) : {}) };
  }
  const sustain = Number.parseInt(q.get('sustain'), 10);
  if (sustain > 0) result.sustained = await sustainedRun(device, sustain, Number.parseInt(q.get('window'), 10) || WINDOW_S);
  viewer.gpuTimer = null;
  viewer.controls.enabled = true;
  viewer.resetCamera();
  viewer.overdrawResult = overdrawDoc(overdraw);
  return result;
}

// One profile orbited for `seconds`, with percentiles per `windowS` window (`?bench=1&sustain=300`). On a phone the
// later windows show whether the device slowed down; this reports the trend and does not explain it.
async function sustainedRun(name, seconds, windowS) {
  const target = new THREE.Vector3(...DEFAULT_VIEW.target);
  await setProfile(name);
  setLook(lookOf(name));
  viewer.resetCamera();
  for (let i = 0; i < WAIT_FRAMES; i++) await nextFrame();
  if (gpu) gpu.samples.length = 0;
  const frames = [];
  const t0 = await nextFrame();
  let last = t0;
  for (let i = 0; (last - t0) / 1000 < seconds; i++) {
    viewer.camera.position.copy(orbitPosition(target, DEFAULT_VIEW.distance, DEFAULT_VIEW.elevationDeg,
      DEFAULT_VIEW.azimuthDeg + DEG_PER_FRAME * i));
    const now = await nextFrame();
    frames.push({ t: (now - t0) / 1000, ms: now - last });
    last = now;
  }
  const gpuSamples = gpu ? gpu.samples.map((x) => ({ t: (x.t - t0) / 1000, ms: x.ms })) : [];
  return { profile: name, seconds, window_s: windowS, windows: windowStats(frames, gpuSamples, windowS) };
}

// ---------- overdraw (P1.3) ----------

// overdraw.json, saved next to bench.json. A separate file because bench.json's shape is fixed by D-07.
function overdrawDoc(profiles) {
  const size = viewer.renderer.getDrawingBufferSize(new THREE.Vector2());
  return {
    canvas: { width: size.x, height: size.y },
    pixel_ratio: viewer.renderer.getPixelRatio(),
    camera: { view: 'default', target_m: [...DEFAULT_VIEW.target], distance_m: DEFAULT_VIEW.distance,
      elevation_deg: DEFAULT_VIEW.elevationDeg, azimuth_deg: DEFAULT_VIEW.azimuthDeg, fov_deg: viewer.camera.fov },
    method: 'Fragments per covered pixel: terrain batches and entities, depth test off, ground disc and wireframe '
      + 'off, one count per fragment in an 8-bit target.',
    profiles,
  };
}

// The overdraw half of bench mode alone, for scripts: each profile at the default view after WAIT_FRAMES.
export async function overdrawRun() {
  await viewer.ready;
  await viewer.risen;
  const keep = { profile: viewer.profile, look: viewer.look, debug: viewer.debug, disc: viewer.groundDiscEnabled };
  setGroundDisc(false);
  setDebug('none');
  viewer.controls.enabled = false;
  const profiles = {};
  for (const name of benchProfiles()) {
    await setProfile(name);
    setLook(lookOf(name));
    viewer.resetCamera();
    for (let i = 0; i < WAIT_FRAMES; i++) await nextFrame();
    profiles[name] = measureOverdraw();
  }
  const doc = overdrawDoc(profiles);
  viewer.controls.enabled = true;
  await setProfile(keep.profile);
  setLook(keep.look);
  setDebug(keep.debug);
  setGroundDisc(keep.disc);
  return doc;
}
viewer.overdrawRun = overdrawRun;

// Show the result and offer it for download. Saving it to build/<aoi>/bench.json is a manual step unless a
// script reads `window.tilepipe.benchResult`.
export function showBench(result) {
  const text = `${JSON.stringify(result, null, 2)}\n`;
  const panel = document.createElement('section');
  panel.id = 'bench';
  panel.className = 'panel';
  const h = panel.appendChild(document.createElement('h2'));
  h.textContent = 'Bench result';
  const a = panel.appendChild(document.createElement('a'));
  a.textContent = 'Download bench.json';
  a.download = 'bench.json';
  a.href = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
  if (viewer.overdrawResult) {
    panel.append(' | ');
    const o = panel.appendChild(document.createElement('a'));
    o.textContent = 'Download overdraw.json';
    o.download = 'overdraw.json';
    o.href = URL.createObjectURL(new Blob([`${JSON.stringify(viewer.overdrawResult, null, 2)}\n`],
      { type: 'application/json' }));
  }
  const pre = panel.appendChild(document.createElement('pre'));
  pre.textContent = text;
  document.getElementById('hud').appendChild(panel);
}
