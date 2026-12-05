// Map layers, extension stage `layers` (Deviation D-26), off by default:
// - NHD streams (public domain) and the synthetic track's route, draped on the terrain in the terrain shader through
//   one overlay texture, so they follow the true surface at every LOD and add no draw call;
// - the track marker, one point primitive and one draw (no triangles), replayed along the timestamped track with
//   play and pause.
// Nothing is fetched until the view is first turned on. All requests are same-origin, under data/<aoi>/.
import * as THREE from 'three';
import overlayGlsl from './shaders/layers_overlay.glsl';
import markerVert from './shaders/marker.vert.glsl';
import markerFrag from './shaders/marker.frag.glsl';
import { composeLayerFrag } from './layer_shader.js';
import { surfaceFrag } from './scatter.js';

const BREAK = 65535; // ends a polyline in layer_streams.u16.bin
const Q_MAX = 65534; // uint16 quantization of TL meters over the extent
const STREAM_SRGB = '#4FB3E8';
const ROUTE_SRGB = '#E8E6E1';
const MARKER_SRGB = '#FF7A1A';
const MARKER_PX = 14; // marker diameter in drawing-buffer pixels
const MARKER_LIFT_M = 0.002; // above the surface, on the table
const REPLAY_RATE = 60; // track seconds per wall-clock second

async function getBuffer(url, signal) {
  const res = await fetch(url, {signal});
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res.arrayBuffer();
}

// Mark every texel a TL polyline passes through, stepping half a texel along each segment.
function rasterize(px, n, extent, pts, channel, channels) {
  const k = n / extent;
  const put = (x, z) => {
    const c = Math.min(n - 1, Math.max(0, Math.floor(x * k)));
    const r = Math.min(n - 1, Math.max(0, Math.floor(z * k)));
    px[(r * n + c) * channels + channel] = 255;
  };
  for (let i = 0; i + 1 < pts.length; i++) {
    const [x0, z0] = pts[i];
    const [x1, z1] = pts[i + 1];
    const steps = Math.max(1, Math.ceil(2 * Math.hypot(x1 - x0, z1 - z0) * k));
    for (let s = 0; s <= steps; s++) put(x0 + ((x1 - x0) * s) / steps, z0 + ((z1 - z0) * s) / steps);
  }
}

export function decodeStreams(u16, extent) {
  const lines = [];
  let cur = [];
  for (let i = 0; i < u16.length; i += 2) {
    if (u16[i] === BREAK) {
      lines.push(cur);
      cur = [];
    } else cur.push([(u16[i] * extent) / Q_MAX, (u16[i + 1] * extent) / Q_MAX]);
  }
  return lines;
}

// Linear interpolation of (x, z) at track time t; rows are t_s, x, z.
export function trackAt(rows, t) {
  const n = rows.length / 3;
  const t0 = rows[0];
  const span = rows[3 * (n - 1)] - t0;
  const tt = t0 + (((t - t0) % span) + span) % span;
  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (rows[3 * mid] <= tt) lo = mid;
    else hi = mid;
  }
  const a = (tt - rows[3 * lo]) / Math.max(1e-9, rows[3 * hi] - rows[3 * lo]);
  return { t: tt, x: rows[3 * lo + 1] + a * (rows[3 * hi + 1] - rows[3 * lo + 1]),
    z: rows[3 * lo + 2] + a * (rows[3 * hi + 2] - rows[3 * lo + 2]) };
}

// deps: { U, rawMaterial, srgbHexToLinear, terrainVert, terrainFrag, heightAt } from main.js
export function createLayers(deps) {
  const group = new THREE.Group();
  group.name = 'layers';
  group.visible = false;
  const state = { tile: null, loading: null, mat: null, classOverlay:null, classSource:null, marker: null, rows: null, t: 0, playing: true,
    last:null, place:null, controller:new AbortController() };

  async function load(tile, signal) {
    const L = tile.layers;
    const base = `data/${tile.tile_id}/`;
    const [sb, tb] = await Promise.all([getBuffer(base + L.streams.file,signal),getBuffer(base + L.track.file,signal)]);
    signal.throwIfAborted();
    const n = L.overlay.width;
    const extent = tile.extent_m;
    // The shader only reads the stream and route channels. Keep RGBA for older tile manifests.
    const packed = L.overlay.format === 'RG8_UNORM';
    const channels = packed ? 2 : 4;
    const px = new Uint8Array(n * n * channels);
    for (const line of decodeStreams(new Uint16Array(sb), extent)) rasterize(px, n, extent, line, 0, channels);
    state.rows = new Float32Array(tb);
    if (state.rows.length !== 3 * L.track.points) throw new Error(`${L.track.file}: ${state.rows.length} floats`);
    const route = [];
    for (let i = 0; i < state.rows.length; i += 3) route.push([state.rows[i + 1], state.rows[i + 2]]);
    rasterize(px, n, extent, route, 1, channels);
    const tex = new THREE.DataTexture(px, n, n, packed ? THREE.RGFormat : THREE.RGBAFormat, THREE.UnsignedByteType);
    Object.assign(tex, { colorSpace: THREE.NoColorSpace, flipY: false, generateMipmaps: false,
      minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter, needsUpdate: true });
    const lin = (hex) => new THREE.Vector3(...deps.srgbHexToLinear(hex));
    state.mat = deps.rawMaterial(deps.terrainVert, composeLayerFrag(deps.terrainFrag, overlayGlsl), {
      ...deps.U, u_layers: { value: tex }, u_streamColor: { value: lin(STREAM_SRGB) },
      u_routeColor: { value: lin(ROUTE_SRGB) }, u_showStreams:{value:1}, u_showRoute:{value:1} }, {xrOutput:true});
    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.BufferAttribute(new Float32Array(3), 3));
    state.marker = new THREE.Points(geom, deps.rawMaterial(markerVert,markerFrag,{
      u_pos: { value: new THREE.Vector3() }, u_sizePx: { value: MARKER_PX }, u_color: { value: lin(MARKER_SRGB) } },{xrOutput:true}));
    state.marker.name = 'track_marker';
    state.marker.frustumCulled = false;
    group.add(state.marker);
    state.t = state.rows[0];
  }

  function position() {
    if (!state.marker || !state.place) return;
    const p = trackAt(state.rows, state.t);
    const { tableY, S, half } = state.place;
    const y = tableY(deps.heightAt(p.x, p.z)) + MARKER_LIFT_M;
    state.marker.material.uniforms.u_pos.value.set((p.x - half) / S, y, (p.z - half) / S);
    state.now = p;
  }

  return {
    group,
    get loaded() { return Boolean(state.marker); },
    setTile(tile) {
      if (state.tile?.tile_id === tile?.tile_id) { state.tile = tile; return; }
      state.controller.abort();
      if (state.marker) {
        state.marker.removeFromParent();
        state.marker.geometry.dispose();
        state.marker.material.dispose();
      }
      state.mat?.uniforms.u_layers.value.dispose();
      state.mat?.dispose();
      state.classOverlay?.dispose();
      Object.assign(state,{tile,loading:null,mat:null,classOverlay:null,classSource:null,marker:null,rows:null,t:0,playing:true,last:null,
        place:null,now:null,controller:new AbortController()});
      group.visible = false;
    },
    ensure() {
      if (!state.tile || !state.tile.layers) return Promise.resolve(false);
      if (!state.loading) {
        const {tile,controller} = state;
        state.loading = load(tile,controller.signal).then(() => {position(); return true;}).catch(error => {
          if (controller.signal.aborted) return false;
          state.loading = null;
          throw error;
        });
      }
      return state.loading;
    },
    // Swap the terrain batches to the overlay material while the view is on (after any class view swap).
    apply(toggles, terrainGroup, classMaterial) {
      const workbench = toggles.syntheticRoute !== undefined;
      group.visible = Boolean(toggles.layers || toggles.syntheticRoute) && this.loaded;
      if (state.marker) state.marker.visible = !workbench;
      if (state.mat) {
        state.mat.uniforms.u_showStreams.value = Number(Boolean(toggles.layers));
        state.mat.uniforms.u_showRoute.value = Number(workbench ? Boolean(toggles.syntheticRoute) : Boolean(toggles.layers));
      }
      if (!group.visible) return;
      let material = state.mat;
      if (toggles.classes && classMaterial) {
        if (state.classSource !== classMaterial) {
          state.classOverlay?.dispose();
          const {u_layers,u_streamColor,u_routeColor,u_showStreams,u_showRoute} = state.mat.uniforms;
          state.classOverlay = deps.rawMaterial(deps.terrainVert,composeLayerFrag(surfaceFrag,overlayGlsl),{
            ...classMaterial.uniforms,u_layers,u_streamColor,u_routeColor,u_showStreams,u_showRoute,
          },{xrOutput:true,polygonOffset:true,polygonOffsetFactor:1,polygonOffsetUnits:1});
          state.classSource = classMaterial;
        }
        material = state.classOverlay;
      }
      for (const object of terrainGroup.children) object.material = material;
    },
    place(tableY, S, half) {
      state.place = { tableY, S, half };
      position();
    },
    // Called once per frame: advance the replay clock while playing.
    tick(now) {
      const dt = state.last == null ? 0 : (now - state.last) / 1000;
      state.last = now;
      if (!group.visible || !state.marker?.visible || !state.playing) return;
      state.t += dt * REPLAY_RATE;
      position();
    },
    get playing() { return state.playing; },
    setPlaying(on) { state.playing = Boolean(on); },
    seek(t) { state.t = t; position(); },
    // Current track sample { t (s since the first point), x, z } in TL meters, or null before loading.
    current() { return state.now ? { ...state.now, t: state.now.t - state.rows[0] } : null; },
    // What the layers add to a frame, for the HUD budget panel.
    counts() {
      const L = state.tile && state.tile.layers;
      return L ? { draws: L.draws, tris: 0, texture_bytes: L.overlay.bytes } : null;
    },
  };
}
