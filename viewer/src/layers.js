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
import { strokeSegment, TRAVEL_COLORS, TRAVEL_MASK_SIZE } from './travel_render.js';

const BREAK = 65535; // ends a polyline in layer_streams.u16.bin
const Q_MAX = 65534; // uint16 quantization of TL meters over the extent
const STREAM_SRGB = '#4FB3E8';
const ROUTE_SRGB = '#E8E6E1';
const MARKER_SRGB = '#FF7A1A';
const MARKER_PX = 14; // marker diameter in drawing-buffer pixels
const MARKER_LIFT_M = 0.002; // above the surface, on the table
const REPLAY_RATE = 60; // track seconds per wall-clock second
const DEFAULT_COVERAGE_SIZE = 1024;

function coverageSize(tile) {
  return tile.layers?.overlay.width ?? DEFAULT_COVERAGE_SIZE;
}

async function getBuffer(url, signal) {
  const res = await fetch(url, {signal});
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res.arrayBuffer();
}

// Rasterize coverage and premultiply the stream phase by that same coverage.
function rasterize(px, n, extent, pts, channel, channels, flow) {
  const k = n / extent;
  const heights = flow && pts.map(([x, z]) => flow.heightAt(x, z));
  const direction = heights && heights[0] < heights[heights.length - 1] ? -1 : 1;
  let phase = flow ? flow.lineIndex * 2.4 : 0;
  for (let i = 0; i + 1 < pts.length; i++) {
    const [x0, z0] = pts[i];
    const [x1, z1] = pts[i + 1];
    const length = Math.hypot(x1 - x0, z1 - z0);
    if (!length) continue;
    let phaseDelta = 0;
    if (flow) {
      // Use source elevations and horizontal distance, independent of vertical exaggeration.
      const grade = Math.max(0, direction * (heights[i] - heights[i + 1]) / length);
      const speed = 2.5 + 10 * grade / (grade + 0.12); // overlay texels per second
      phaseDelta = direction * length * k * flow.angularSpeed / speed;
    }
    strokeSegment(n, x0 * k, z0 * k, (x1 - x0) * k, (z1 - z0) * k, 0.68, (index, coverage, t) => {
      const offset = index * channels + channel;
      if (coverage <= px[offset]) return;
      px[offset] = coverage;
      if (flow) {
        const angle = phase + phaseDelta * t;
        flow.pixels[index * 2] = Math.round(128 + coverage * 127 / 255 * Math.cos(angle));
        flow.pixels[index * 2 + 1] = Math.round(128 + coverage * 127 / 255 * Math.sin(angle));
      }
    });
    phase += phaseDelta;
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

// deps: { rawMaterial, srgbHexToLinear, terrainVert, heightAt } from main.js
export function createLayers(deps) {
  const group = new THREE.Group();
  group.name = 'layers';
  group.visible = false;
  const state = { tile:null, loading:null, pixels:null, flowPixels:null, marker:null, rows:null, t:0, playing:true,
    last:null, place:null, controller:new AbortController() };
  const variants = new Map();
  let residentStreams = null;
  let residentTravel = null;
  const motionPreference = matchMedia('(prefers-reduced-motion: reduce)');
  const angularSpeed = 2 * Math.PI / 2.4;
  const lin = hex => new THREE.Vector3(...deps.srgbHexToLinear(hex));
  const uniforms = {
    u_layers:{value:null}, u_travelMask:{value:null}, u_streamColor:{value:lin(STREAM_SRGB)}, u_routeColor:{value:lin(ROUTE_SRGB)},
    u_streamFlow:{value:null}, u_streamClock:{value:new THREE.Vector2()}, u_animateStreams:{value:0},
    u_roadColor:{value:lin(TRAVEL_COLORS.road)}, u_trailColor:{value:lin(TRAVEL_COLORS.trail)},
    u_railColor:{value:lin(TRAVEL_COLORS.rail)}, u_showStreams:{value:0}, u_showRoute:{value:0}, u_showTravel:{value:0},
  };

  function coverageTexture(pixels,size) {
    if (!pixels) return null;
    const format = pixels.length === size * size * 2 ? THREE.RGFormat : THREE.RGBAFormat;
    const texture = new THREE.DataTexture(pixels,size,size,format,THREE.UnsignedByteType);
    Object.assign(texture,{generateMipmaps:true,minFilter:THREE.LinearMipmapLinearFilter,
      magFilter:THREE.LinearFilter,needsUpdate:true});
    return texture;
  }

  function syncTextures(streams,travel) {
    if (residentStreams !== streams) {
      uniforms.u_layers.value?.dispose();
      uniforms.u_layers.value = coverageTexture(streams,coverageSize(state.tile));
      residentStreams = streams;
    }
    if (residentTravel !== travel) {
      uniforms.u_travelMask.value?.dispose();
      uniforms.u_travelMask.value = coverageTexture(travel,TRAVEL_MASK_SIZE);
      residentTravel = travel;
    }
  }

  function removeVariant(baseMaterial) {
    variants.get(baseMaterial)?.dispose();
    variants.delete(baseMaterial);
  }

  async function load(tile, signal) {
    const L = tile.layers;
    const base = `data/${tile.tile_id}/`;
    const [sb, tb] = await Promise.all([getBuffer(base + L.streams.file,signal),getBuffer(base + L.track.file,signal)]);
    signal.throwIfAborted();
    const n = coverageSize(tile);
    const extent = tile.extent_m;
    // The shader only reads the stream and route channels. Keep RGBA for older tile manifests.
    const packed = L.overlay.format === 'RG8_UNORM';
    const channels = packed ? 2 : 4;
    const px = new Uint8Array(n * n * channels);
    const flowPixels = new Uint8Array(n * n * 2).fill(128);
    const flow = {pixels:flowPixels,heightAt:deps.heightAt,angularSpeed,lineIndex:0};
    for (const line of decodeStreams(new Uint16Array(sb), extent)) {
      rasterize(px, n, extent, line, 0, channels, flow);
      flow.lineIndex++;
    }
    const rows = new Float32Array(tb);
    if (rows.length !== 3 * L.track.points) throw new Error(`${L.track.file}: ${rows.length} floats`);
    const route = [];
    for (let i = 0; i < rows.length; i += 3) route.push([rows[i + 1], rows[i + 2]]);
    rasterize(px, n, extent, route, 1, channels);
    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.BufferAttribute(new Float32Array(3), 3));
    state.marker = new THREE.Points(geom, deps.rawMaterial(markerVert,markerFrag,{
      u_pos: { value: new THREE.Vector3() }, u_sizePx: { value: MARKER_PX }, u_color: { value: lin(MARKER_SRGB) } },{xrOutput:true}));
    state.marker.name = 'track_marker';
    state.marker.frustumCulled = false;
    group.add(state.marker);
    Object.assign(state,{rows,pixels:px,flowPixels,t:rows[0]});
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
    get samples() { return Number(Boolean(residentStreams)) + Number(Boolean(residentTravel)) + uniforms.u_animateStreams.value; },
    get encodedBytes() {
      const L = state.tile?.layers;
      return residentStreams && L ? (L.streams.bytes ?? 0) + (L.track.bytes ?? 0) : 0;
    },
    removeVariant,
    setTile(tile) {
      if (state.tile?.tile_id === tile?.tile_id) { state.tile = tile; return; }
      state.controller.abort();
      if (state.marker) {
        state.marker.removeFromParent();
        state.marker.geometry.dispose();
        state.marker.material.dispose();
      }
      syncTextures(null,null);
      uniforms.u_streamFlow.value?.dispose();
      uniforms.u_streamFlow.value = null;
      uniforms.u_animateStreams.value = 0;
      uniforms.u_showStreams.value = 0;
      for (const material of variants.keys()) removeVariant(material);
      Object.assign(state,{tile,loading:null,pixels:null,flowPixels:null,marker:null,rows:null,t:0,playing:true,last:null,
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
    // Composite enabled coverage directly on the active terrain material.
    apply(toggles,terrainGroup,baseMaterial,baseFragment,travel) {
      const workbench = toggles.syntheticRoute !== undefined;
      const streams = Boolean(toggles.layers) && this.loaded;
      const route = (workbench ? Boolean(toggles.syntheticRoute) : streams) && this.loaded;
      group.visible = streams || route;
      if (state.marker) state.marker.visible = !workbench;
      syncTextures(group.visible ? state.pixels : null,travel ?? null);
      uniforms.u_showStreams.value = Number(streams);
      if (!streams && !route && !travel) return;
      uniforms.u_showRoute.value = Number(route);
      uniforms.u_showTravel.value = Number(Boolean(travel));
      if (!variants.has(baseMaterial)) {
        variants.set(baseMaterial,deps.rawMaterial(deps.terrainVert,composeLayerFrag(baseFragment,overlayGlsl),{
          ...baseMaterial.uniforms,...uniforms,
        },{xrOutput:true,polygonOffset:true,polygonOffsetFactor:1,polygonOffsetUnits:1}));
      }
      for (const object of terrainGroup.children) object.material = variants.get(baseMaterial);
    },
    place(tableY, S, half) {
      state.place = { tableY, S, half };
      position();
    },
    // Update the water highlight clock independently of track playback.
    tick(now) {
      const animate = uniforms.u_showStreams.value && !motionPreference.matches;
      uniforms.u_animateStreams.value = Number(Boolean(animate));
      if (animate) {
        if (!uniforms.u_streamFlow.value) {
          const size = coverageSize(state.tile);
          const texture = new THREE.DataTexture(state.flowPixels,size,size,THREE.RGFormat,THREE.UnsignedByteType);
          Object.assign(texture,{generateMipmaps:true,minFilter:THREE.LinearMipmapLinearFilter,
            magFilter:THREE.LinearFilter,needsUpdate:true});
          uniforms.u_streamFlow.value = texture;
        }
        const angle = now / 1000 * angularSpeed;
        uniforms.u_streamClock.value.set(Math.cos(angle), Math.sin(angle));
      }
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
      if (!L) return null;
      let textureBytes = 0;
      for (const {value: texture} of [uniforms.u_layers, uniforms.u_streamFlow, uniforms.u_travelMask]) {
        if (!texture) continue;
        const {width, data} = texture.image;
        const channels = data.length / (width * width);
        for (let size = width; size > 0; size >>= 1) textureBytes += size * size * channels;
      }
      return {draws:L.draws, tris:0, texture_bytes:textureBytes};
    },
  };
}
