// Viewer entry point: loading, render path, entities (SPEC 13.1 to 13.4, 13.6).
// three.js supplies the window, loaders, and camera. All shading is the standalone GLSL in shaders/.
// Every URL is relative and same-origin.
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { createCamera, createControls, DEFAULT_VIEW, resetView } from './camera.js';
import { fieldRoute, sampleFieldRoute } from './field-routes.js';
import { truckRoute, sampleTruckRoute } from './truck-routes.js';
import { trafficStep } from './traffic.js';
import { advanceTruck } from './truck-navigation.js';
import { surveyPlans, surveyPose } from './survey-routes.js';
import terrainVert from './shaders/terrain.vert.glsl';
import terrainFrag from './shaders/terrain.frag.glsl';
import entityVert from './shaders/entity.vert.glsl';
import entityFrag from './shaders/entity.frag.glsl';
import compositeVert from './shaders/composite.vert.glsl';
import compositeFrag from './shaders/composite.frag.glsl';
import lineFrag from './shaders/line.frag.glsl';
import overdrawCountFrag from './shaders/overdraw_count.frag.glsl';
import overdrawHeatFrag from './shaders/overdraw_heat.frag.glsl';
import { createScatter, surfaceFrag } from './scatter.js';
import { createLayers } from './layers.js';
import { createMapContext } from './map_context.js';
import { composeImageryFrag } from './map_shader.js';
import { decodeTravel, rasterizeTravel, TRAVEL_MASK_SIZE } from './travel_render.js';
import { createTravelLabels } from './travel_labels.js';
import { createRadar } from './radar.js';
import { createEntityLighting, disposeEntityMaterial, loadPbrEntity } from './entity_materials.js';
import { mountProductionWorkbench } from './ui/production.js';
import { assetDisplayName } from './ui/assets/files.js';
import { createXrPresentation } from './ui/display/xr-presentation.js';
import { createBackdropTexture } from './ui/display/backdrop-texture.js';
import { createTerrainView } from './ui/scene/camera-bridge.js';
import { createSceneItemSpherePicker } from './scene-item-picker.js';
import { ChunkScheduler } from './streaming.js';
import { observeTerrainTransfers } from './streaming_telemetry.js';
import { createResourceInventory } from './resource_inventory.js';
import { textureResidency } from '../../tools/capture/performance/resources.mjs';
import { parseReplay } from './replay.js';
import { loadSourceAnalysis } from './ui/scene/source-grid.js';
import { showWorkbenchRecovery } from './ui/recovery.js';
import { captureVisitorBenchmark } from './ui/visitor_capture.js';
import {createIntroMotion, fadeMaterial, introSteps} from './intro_motion.js';

// Route history changes the address, while published assets remain relative to the boot project.
const projectBase = new URL('.',document.baseURI);
const shellBase = document.querySelector('base');
if (shellBase) shellBase.href = projectBase.href;
const params = new URLSearchParams(location.search);
export const legacyMode = ['probe', 'bench', 'present', 'tour', 'legacy'].some(key => params.get(key) === '1');

const FALLBACK_TEXT = 'This demo needs WebGL2 with float render targets. You can still browse the asset catalog.';
const LIGHT_DIR = [-0.5, 0.70710678, -0.5]; // TL: light from the northwest, 45 degrees up (10.2)
const ACCENT = '#FF7A1A';
const GROUND_DISC = '#15181C';
const GRADIENT_TOP = '#3A3A3A';
const GRADIENT_BOTTOM = '#1E1E1E';
const TABLE_LIFT = 0.010; // table meters, 6.1
const RISE_MS = 1200; // P1.6 rise-in on load
const OVERDRAW_READ_EVERY = 30; // frames between live readbacks in the overdraw view

// ---------- small helpers ----------

export function srgbHexToLinear(hex) {
  const v = parseInt(hex.slice(1), 16);
  return [(v >> 16) & 255, (v >> 8) & 255, v & 255].map((c) => {
    const s = c / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
}
const vec3Linear = (hex) => new THREE.Vector3(...srgbHexToLinear(hex));

// The shader files start with `#version 300 es` so they compile on their own. three.js writes that line
// itself for `glslVersion: THREE.GLSL3`, so it is removed here to avoid a duplicate directive.
const glsl3 = (src) => src.replace(/^#version 300 es\r?\n/, '');

const xrSrgb = {value:0};
function xrOutputFragment(source) {
  return source.replace('void main()', 'void shadeScene()') + `
uniform float u_xrSrgb;
vec3 encodeSrgb(vec3 value) {
  vec3 rgb = clamp(value, 0.0, 1.0);
  return mix(rgb * 12.92, 1.055 * pow(rgb, vec3(1.0 / 2.4)) - 0.055, step(vec3(0.0031308), rgb));
}
void main() {
  shadeScene();
  if (u_xrSrgb > 0.5) fragColor.rgb = encodeSrgb(fragColor.rgb);
}
`;
}

function rawMaterial(vertexShader, fragmentShader, uniforms, {xrOutput = false,...extra} = {}) {
  return new THREE.RawShaderMaterial({
    glslVersion: THREE.GLSL3,
    vertexShader: glsl3(vertexShader),
    fragmentShader:glsl3(xrOutput ? xrOutputFragment(fragmentShader) : fragmentShader),
    uniforms:xrOutput ? {...uniforms,u_xrSrgb:xrSrgb} : uniforms,
    side: THREE.FrontSide,
    depthTest: true,
    depthWrite: true,
    blending: THREE.NoBlending,
    ...extra,
  });
}

let bytesLoaded = 0;
let bytesExpected = 1;
const progressBar = { el: null };

function showProgress() {
  if (!progressBar.el) {
    const outer = document.getElementById('progress') || document.body.appendChild(document.createElement('div'));
    outer.id = 'progress';
    if (!outer.firstChild) {
      outer.style.cssText = 'position:fixed;left:0;right:0;bottom:0;height:3px;background:rgba(255,255,255,0.08);z-index:10';
      const bar = outer.appendChild(document.createElement('div'));
      bar.style.cssText = `height:100%;width:0;background:${ACCENT}`;
    }
    progressBar.el = outer;
  }
  progressBar.el.hidden = false;
  progressBar.el.firstChild.style.width = `${Math.min(100, (100 * bytesLoaded) / bytesExpected).toFixed(1)}%`;
}

// Fetch with byte counting for the progress bar (13.2 step 7).
async function fetchBytes(url, {signal, track = legacyMode, sameOrigin = false} = {}) {
  let res;
  try { res = await fetch(new URL(url,projectBase),sameOrigin ? {signal,mode:'same-origin',redirect:'error'} : {signal}); }
  catch (error) {
    if (!signal?.aborted && error instanceof TypeError) error.retryable = true;
    throw error;
  }
  if (!res.ok) {
    const error = new Error(`${url}: HTTP ${res.status}`);
    error.retryable = res.status === 408 || res.status === 429 || res.status >= 500;
    throw error;
  }
  if (!track) return new Uint8Array(await res.arrayBuffer());
  const parts = [];
  let n = 0;
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    n += value.length;
    bytesLoaded += value.length;
    showProgress();
  }
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

async function fetchJson(url, optional = false, options) {
  try {
    return JSON.parse(new TextDecoder().decode(await fetchBytes(url, options)));
  } catch (e) {
    if (optional) return null;
    throw e;
  }
}

// ---------- support check and fallback (13.4 step 1, 13.10) ----------

// WebGL2 plus a framebuffer-complete RGBA16F target with 4 MSAA samples, and its single-sample resolve texture.
export function supportsFloatTarget(gl) {
  if (!gl || typeof WebGL2RenderingContext === 'undefined' || !(gl instanceof WebGL2RenderingContext)) return false;
  if (!gl.getExtension('EXT_color_buffer_float')) return false;
  if (gl.getParameter(gl.MAX_SAMPLES) < 4) return false;
  const fb = gl.createFramebuffer();
  const rb = gl.createRenderbuffer();
  const tex = gl.createTexture();
  gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
  gl.bindRenderbuffer(gl.RENDERBUFFER, rb);
  gl.renderbufferStorageMultisample(gl.RENDERBUFFER, 4, gl.RGBA16F, 4, 4);
  gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.RENDERBUFFER, rb);
  let ok = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA16F, 4, 4);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
  ok = ok && gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE && gl.getError() === gl.NO_ERROR;
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  gl.bindRenderbuffer(gl.RENDERBUFFER, null);
  gl.bindTexture(gl.TEXTURE_2D, null);
  gl.deleteFramebuffer(fb);
  gl.deleteRenderbuffer(rb);
  gl.deleteTexture(tex);
  return ok;
}

function startupMessage(message) {
  const banner = document.querySelector('#startup [role="status"]');
  if (banner) banner.textContent = message;
}

function attachGraphicsRecovery(canvas,config) {
  let fallback;
  let focus;
  const graphics = new AbortController();
  const root = document.getElementById('workbench');
  const loseContext = viewer.renderer.getContext().getExtension('WEBGL_lose_context');
  canvas.addEventListener('webglcontextlost',event => {
    event.preventDefault();
    if (fallback) return;
    focus = document.activeElement;
    viewer.renderer.setAnimationLoop(null);
    viewer.workbench.pauseExtraGraphics();
    void viewer.workbench.exitImmersive?.();
    root.hidden = true;
    fallback = showWorkbenchRecovery({config,title:'Graphics interrupted',
      note:'You can keep the current task while graphics recover or open the static evidence.',
      retry() {
        fallback.update('Retrying graphics…');
        loseContext?.restoreContext();
      },
      back:() => location.reload(),
    });
  },{signal:graphics.signal});
  canvas.addEventListener('webglcontextrestored',() => {
    if (!fallback) return;
    fallback.close();
    fallback = null;
    root.hidden = false;
    viewer.frameSurface = null;
    viewer.renderer.setAnimationLoop(frame);
    const target = focus?.isConnected && !focus.closest('[hidden]') ? focus : canvas;
    target.focus();
  },{signal:graphics.signal});
  return () => {
    graphics.abort();
    fallback?.close();
  };
}

async function showFallback(canvas) {
  canvas.remove();
  const box = document.createElement('div');
  box.id = 'fallback';
  box.style.cssText = 'max-width:960px;margin:40px auto;padding:0 16px;color:#E8E6E1;font:15px system-ui,"Segoe UI",Roboto,Helvetica,Arial,sans-serif';
  const img = box.appendChild(document.createElement('img'));
  img.src = 'assets/fallback.jpg';
  img.alt = 'Still image of the terrain tile';
  img.style.cssText = 'display:block;width:100%;height:auto';
  const p = box.appendChild(document.createElement('p'));
  p.textContent = FALLBACK_TEXT;
  const cfg = await fetchJson('config.json', true);
  const url = cfg && typeof cfg.video_url === 'string' ? cfg.video_url : '';
  if (/^https?:\/\//.test(url) || /^[\w./-]+$/.test(url)) {
    const a = box.appendChild(document.createElement('a'));
    a.href = url;
    a.textContent = 'Watch the walkthrough';
    a.style.color = ACCENT;
  }
  document.body.appendChild(box);
  viewer.fallback = true;
}

// ---------- textures (13.2 steps 3 and 4) ----------

const BYTES_PER_TEXEL = { RG8_UNORM: 2, RGBA8_UNORM: 4 };
const THREE_FORMAT = { RG8_UNORM: THREE.RGFormat, RGBA8_UNORM: THREE.RGBAFormat };

function makeDataTexture(desc, bytes) {
  const bpt = BYTES_PER_TEXEL[desc.format];
  const mipmaps = [];
  let offset = 0;
  for (let i = 0; i < desc.mip_levels; i++) {
    const width = Math.max(1, desc.width >> i);
    const height = Math.max(1, desc.height >> i);
    const n = width * height * bpt;
    mipmaps.push({ data: bytes.subarray(offset, offset + n), width, height });
    offset += n;
  }
  if (offset !== bytes.length) throw new Error(`${desc.file}: ${bytes.length} bytes, levels declare ${offset}`);
  const tex = new THREE.DataTexture(mipmaps[0].data, desc.width, desc.height, THREE_FORMAT[desc.format],
    THREE.UnsignedByteType);
  tex.mipmaps = mipmaps;
  tex.colorSpace = THREE.NoColorSpace;
  tex.generateMipmaps = false;
  tex.flipY = false;
  tex.unpackAlignment = 1;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  const single = desc.mip_levels === 1;
  tex.minFilter = single ? THREE.LinearFilter : THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.anisotropy = 1;
  tex.needsUpdate = true;
  return tex;
}

// ---------- viewer state ----------

export const viewer = {
  fallback: false,
  tile: null,
  scene: null,
  validation: null,
  looks: {},
  profile: null,
  look: null,
  exaggeration: 1.5,
  assetScale: 40,
  toggles: { contours: true, grid: true, entities: true, slope: false, scatter: false, classes: false, layers: false, state:false }, // slope: P1.5; scatter, classes: D-23; layers: D-26
  debug: 'none', // none | wireframe | lod | overdraw (P1.3)
  groundDiscEnabled: true,
  groundDisc: { tris: 96, draws: 1 }, // drawn in the opaque look; no rule counts it, the HUD says so (X6)
  cpu: { height: null, nao: null }, // level 0 copies for the cursor readout
  sceneInfo: { triangles: 0, calls: 0 }, // counts after the scene pass, before the composite
  frameId: 0,
  entitySubmissions: [], // actual callbacks for the current scene pass, not catalog membership
  renderer: null,
  camera: null,
  controls: null,
  ready: null,
  textureBytesLoaded: 0,
  gpuTimer: null, // { begin(), end() } around the two passes; set by bench mode when the timer extension exists
  onFrame: null, // optional per-frame hook, called after the composite
  rise: 1, // P1.6: vertical scale of the table transform, 0 to 1 during the rise-in, exactly 1 after it
  risen: Promise.resolve(0), // resolves with the rise-in duration in ms (0 when skipped)
  overdrawLive: null, // P1.3: last readback in the overdraw view, { mean_overdraw, fragments, covered_px }
};

const U = {
  // terrain uniforms (10.2)
  u_tableFromTL: { value: new THREE.Matrix4() },
  u_height: { value: null },
  u_nao: { value: null },
  u_hMin: { value: 0 },
  u_hMax: { value: 1 },
  u_exag: { value: 1.5 },
  u_extent: { value: 10240.0 },
  u_radarAngle: { value: 0 },
  u_radarEnabled: { value: 0 },
  u_radarDirection: { value: 1 },
  u_gridOffset: { value: new THREE.Vector2() },
  u_ramp: { value: [0, 1, 2, 3].map(() => new THREE.Vector3()) },
  u_rampT: { value: [0, 0, 0, 0] },
  u_lightDir: { value: new THREE.Vector3(...LIGHT_DIR) },
  u_additive: { value: 0 },
  u_kDim: { value: 1 },
  u_aoFloor: { value: 0 },
  u_shadeBase: { value: 0 },
  u_shadeGain: { value: 0 },
  u_shadeMax: { value: 0 },
  u_lineColor: { value: new THREE.Vector3() },
  u_plinthColor: { value: new THREE.Vector3() },
  u_alphaMinor: { value: 0 },
  u_alphaIndex: { value: 0 },
  u_alphaGrid: { value: 0 },
  u_interval: { value: 20.0 },
  u_indexEvery: { value: 5.0 },
  u_wMinor: { value: 0.75 },
  u_wIndex: { value: 1.25 },
  u_wGrid: { value: 0.75 },
  u_chunkLod: { value: new Array(16).fill(0) },
  u_debugLod: { value: 0 },
  u_slopeClasses: { value: 0 }, // P1.5 (D-21)
  u_introStreams: {value:1}, u_introTravel:{value:1}, u_introImagery:{value:1},
};

const introMotion = createIntroMotion();
let introFrame = introMotion.tick(0);
let introFeaturesDirty = true;
const introPreference = window.matchMedia('(prefers-reduced-motion: reduce)');

function updateIntroFeatures() {
  if (legacyMode || !viewer.look) return;
  if (introFrame.complete && !introFeaturesDirty) return;
  introFeaturesDirty = !introFrame.complete;
  const look = viewer.looks[viewer.look];
  const density = viewer.display?.treatment?.contourDensity ?? 1;
  U.u_alphaMinor.value = look.alpha_minor * Number(viewer.toggles.contours) * density * introFrame.feature(0);
  U.u_alphaIndex.value = look.alpha_index * Number(viewer.toggles.contours) * introFrame.feature(0);
  U.u_alphaGrid.value = look.alpha_grid * Number(viewer.toggles.grid) * density * introFrame.feature(1);
  U.u_introTravel.value = introFrame.feature(3);
  U.u_introImagery.value = introFrame.imagery;
  U.u_introStreams.value = introFrame.feature(2);
  const features = entityGroup.children.filter(child => child !== stems?.mesh);
  features.forEach((mesh,index) => {
    for (const material of [mesh.material].flat()) if (material) fadeMaterial(material,introFrame.entity(index,features.length));
  });
  if (stems) fadeMaterial(stems.mesh.material,introFrame.entity(features.length - 1,features.length));
  scatter.group.traverse(object => {
    for (const material of [object.material].flat()) if (material) fadeMaterial(material,introFrame.feature(4));
  });
  layers.group.traverse(object => {
    for (const material of [object.material].flat()) if (material) fadeMaterial(material,introFrame.feature(3));
  });
  if (replayMarker) fadeMaterial(replayMarker.material,introFrame.feature(3));
}

function replayIntro() {
  if (!viewer.tile || introPreference.matches) return;
  introMotion.begin(viewer.tile.tile_id, false, {restart: true});
  if (viewer.coverage === 'settled') introMotion.entitiesReady();
}

function updateIntro(timestampMs) {
  if (legacyMode) return;
  const visible = !document.hidden && !viewer.renderer.xr.isPresenting && !viewer.immersive &&
    (!viewer.workbench || viewer.workbench.isSceneVisible());
  introFrame = introMotion.tick(timestampMs,{visible,reducedMotion:introPreference.matches});
  if (viewer.workbench && visible && introFrame.location) {
    viewer.workbench.presentIntro(introFrame, introSteps);
    viewer.renderer.domElement.style.scale = introFrame.footprint === 1 ? '' : String(introFrame.footprint);
  }
  if (viewer.tile && viewer.rise !== introFrame.rise) {
    viewer.rise = introFrame.rise;
    applyTable();
  }
  if (introFrame.angle && viewer.controls.enabled && viewer.controls.enableRotate) {
    const offset = viewer.camera.position.clone().sub(viewer.controls.target);
    offset.applyAxisAngle(new THREE.Vector3(0,1,0),introFrame.angle);
    viewer.camera.position.copy(viewer.controls.target).add(offset);
  }
  viewer.intro = {location:introFrame.location,elapsed:introFrame.elapsed,rotating:introFrame.rotating,
    rise:introFrame.rise,contours:introFrame.feature(0),grid:introFrame.feature(1),streams:introFrame.feature(2),
    entities:entityGroup.children.filter(child => child !== stems?.mesh).map((_,i,all) => introFrame.entity(i,all.length))};
  updateIntroFeatures();
}

const scene = new THREE.Scene();
const tableSpace = new THREE.Group();
scene.add(tableSpace);
const terrainGroup = new THREE.Group();
const wireGroup = new THREE.Group();
const entityGroup = new THREE.Group();
tableSpace.add(terrainGroup, wireGroup, entityGroup);
const radar = createRadar({parent:tableSpace, uniforms:U});
tableSpace.add(createEntityLighting());
terrainGroup.matrixAutoUpdate = false;
wireGroup.matrixAutoUpdate = false;

let terrainMat;
let wireMat;
let stemMat;
let discMesh;
let featureMarker;
let replayMarker;
let currentReplay = null;
let benchmarkHero = null;
let stems = null; // { mesh, items: [{ instance, x, z }] }
let instances = []; // { mesh, index, entry, yTL, scale }
let fieldScenes = false;
let autoIntro = false;
let fieldSceneStart = null;
let fieldSceneFrame = null;
let trafficRelief = null;
let movingFieldAssets = [];
let trafficTrucks = [];
let rt;
let compositeScene;
let compositeCam;
let compositeMat;
let loadToken = 0;
let countRT; // P1.3 overdraw count target, 8-bit, one count per fragment
let heatScene;
let odTerrainMat;
let odEntityMat;
let odStemMat;
let overdrawFrames = 0;
// D-23: surface classes and scatter meshes, fetched on first use; scene.add below
const scatter = createScatter({ U, rawMaterial, entityMaterial, srgbHexToLinear });
tableSpace.add(scatter.group);
// D-26: map layers (streams, synthetic track), fetched on first use. The marker height reads the HUD's CPU height copy.
const layers = createLayers({ rawMaterial, srgbHexToLinear, terrainVert,
  heightAt: (x, z) => viewer.hud.heightAt(viewer.cpu.height, viewer.tile, x, z) });
tableSpace.add(layers.group);
const imageryFrag = composeImageryFrag(terrainFrag);
// Only the short dissolve uses the multi-map shader. Steady views retain their
// original materials, texture bindings and render cost.
const dissolveFrag = surfaceFrag.replace('uniform sampler2D u_class;', `
uniform sampler2D u_class;
uniform sampler2D u_imagery;
uniform float u_introImagery;
uniform vec4 u_mapWeights;`).replace('vec3 base = u_classColor[classIndex];', `
  vec3 relief = ramp(t);
  vec3 aerial = mix(relief,texture(u_imagery,v_tl.xz/u_extent).rgb,u_introImagery);
  float slopeTintWeight = 0.6 * u_mapWeights.y;
  vec3 base = ((u_mapWeights.x + u_mapWeights.y - slopeTintWeight) * relief
    + u_mapWeights.z * u_classColor[classIndex] + u_mapWeights.w * aerial) / (1.0 - slopeTintWeight);`)
  .replace('0.6 * u_slopeClasses','0.6 * u_mapWeights.y');
const mapColors = Array.from({length:8},() => new THREE.Vector3());
const mapWeights = new THREE.Vector4(1,0,0,0);
const dissolveMaterial = rawMaterial(terrainVert,dissolveFrag,{...U,
  u_mapWeights:{value:mapWeights},u_class:{value:null},u_classColor:{value:mapColors},u_imagery:{value:null},
},{xrOutput:true,polygonOffset:true,polygonOffsetFactor:1,polygonOffsetUnits:1});
const mapStart = mapWeights.clone();
let shownMode = 0, fadeStarted = null, shownTile, releasePhoto;

function updateMapDissolve(now) {
  if (legacyMode || !viewer.tile) return;
  const photo = mapContext.resource('imagery')?.material.uniforms.u_imagery.value;
  const surface = scatter.classMaterial?.uniforms;
  const mode = photo ? 3 : viewer.toggles.classes && surface ? 2 : viewer.toggles.slope ? 1 : 0;
  const immediate = shownTile !== viewer.tile.tile_id;
  shownTile = viewer.tile.tile_id;
  if (mode !== shownMode || immediate) {
    mapStart.copy(mapWeights);
    fadeStarted = now;
    shownMode = mode;
  }
  if (fadeStarted === null) {
    if (releasePhoto && photo) {
      releasePhoto();
      releasePhoto = null;
      dissolveMaterial.uniforms.u_imagery.value = null;
    }
    return;
  }
  const duration = introPreference.matches ? 240 : 880;
  const t = immediate ? 1 : Math.min(1,Math.max(0,(now-fadeStarted)/duration));
  const eased = t*t*(3-2*t);
  mapWeights.copy(mapStart).multiplyScalar(1-eased);
  mapWeights.setComponent(mode,mapWeights.getComponent(mode)+eased);
  if (t === 1) {
    fadeStarted = null;
    dissolveMaterial.uniforms.u_imagery.value = null;
    releasePhoto?.();
    releasePhoto = null;
    applyUniformsFromLook();
    return;
  }
  const uniforms = dissolveMaterial.uniforms;
  if (photo) uniforms.u_imagery.value = photo;
  uniforms.u_class.value = surface?.u_class.value ?? null;
  uniforms.u_classColor.value = surface?.u_classColor.value ?? mapColors;
  for (const mesh of terrainGroup.children) mesh.material = dissolveMaterial;
  layers.apply(viewer.toggles,terrainGroup,dissolveMaterial,dissolveFrag,mapContext.resource('travel')?.mask);
}
const mapContextObservers = new Set();
let travelLabels;
const mapContext = createMapContext(loadMapLayer,snapshot => {
  if (snapshot.travel.status !== 'ready') travelLabels?.draw({});
  if (viewer.tile) applyUniformsFromLook();
  for (const listener of mapContextObservers) listener(snapshot);
});

function observeMapContext(listener) {
  mapContextObservers.add(listener);
  listener(mapContext.snapshot());
  return () => mapContextObservers.delete(listener);
}

function entityMaterial(hex, extra = {}) {
  return rawMaterial(entityVert, entityFrag, {
    u_lightDir: U.u_lightDir,
    u_additive: U.u_additive,
    u_baseColor: { value: vec3Linear(hex) },
  }, {xrOutput:true,...extra});
}

// TL to table (6.1): Xt = (x - E/2) / S, Yt = (y - h_min) * V / S + 0.010, Zt = (z - E/2) / S.
// During the rise-in (P1.6) V is scaled by `k`; with k = 1 the arithmetic is the plain formula, bit for bit.
function tableFromTL(V0, k = viewer.rise) {
  const V = V0 * k;
  const S = viewer.tile.table.scale;
  const half = viewer.tile.extent_m / 2;
  const hMin = viewer.tile.height.min;
  return new THREE.Matrix4().set(
    1 / S, 0, 0, -half / S,
    0, V / S, 0, -hMin * V / S + TABLE_LIFT,
    0, 0, 1 / S, -half / S,
    0, 0, 0, 1,
  );
}

function tableY(yTL) {
  return (yTL - viewer.tile.height.min) * (viewer.exaggeration * viewer.rise) / viewer.tile.table.scale + TABLE_LIFT;
}

function keepOverviewCameraAboveTerrain() {
  const {camera,controls,cpu,tile} = viewer;
  if (viewer.selectedItem || !tile || !cpu.height) return;
  const half = tile.extent_m / 2;
  const x = camera.position.x * tile.table.scale + half;
  const z = camera.position.z * tile.table.scale + half;
  if (x < 0 || x > tile.extent_m || z < 0 || z > tile.extent_m) return;
  // Leave room for the near plane while keeping the current orbit target.
  const floor = tableY(viewer.hud.heightAt(cpu.height,tile,x,z)) + 2 * camera.near;
  if (camera.position.y < floor) {
    camera.position.y = floor;
    camera.lookAt(controls.target);
  }
}

// ---------- look, exaggeration, toggles ----------

function applyUniformsFromLook() {
  const look = viewer.looks[viewer.look];
  const additive = look.mode === 'additive';
  U.u_additive.value = additive ? 1 : 0;
  look.ramp.forEach((stop, i) => {
    U.u_ramp.value[i].set(...srgbHexToLinear(stop.srgb));
    U.u_rampT.value[i] = stop.t;
  });
  U.u_kDim.value = look.k_dim;
  U.u_aoFloor.value = look.ao_floor;
  U.u_shadeBase.value = look.shade_base;
  U.u_shadeGain.value = look.shade_gain;
  U.u_shadeMax.value = look.shade_max;
  U.u_lineColor.value.set(...srgbHexToLinear(look.line_srgb));
  U.u_plinthColor.value.set(...srgbHexToLinear(look.plinth_srgb));
  const c = viewer.toggles.contours ? 1 : 0;
  U.u_alphaMinor.value = look.alpha_minor * c;
  U.u_alphaIndex.value = look.alpha_index * c;
  U.u_alphaGrid.value = look.alpha_grid * (viewer.toggles.grid ? 1 : 0);
  stemMat.uniforms.u_baseColor.value.copy(U.u_lineColor.value);
  const treatment = viewer.display?.treatment;
  const alpha = treatment?.blend === 'alpha-blend';
  compositeMat.uniforms.u_additive.value = additive ? 1 : 0;
  compositeMat.uniforms.u_alphaBlend.value = alpha ? 1 : 0;
  compositeMat.uniforms.u_bgGain.value = additive ? legacyMode ? look.bg_gain : 1 : 0;
  compositeMat.uniforms.u_displayGain.value = additive ? look.display_gain : 1;
  viewer.renderer.setClearColor(new THREE.Color().setRGB(...srgbHexToLinear(
    alpha || additive ? '#000000' : look.clear_srgb), THREE.LinearSRGBColorSpace), alpha ? 0 : 1);
  if (treatment) {
    U.u_alphaMinor.value *= treatment.contourDensity;
    U.u_alphaGrid.value *= treatment.contourDensity;
  }
  discMesh.visible = !additive && !alpha && viewer.groundDiscEnabled;
  entityGroup.visible = viewer.toggles.entities;
  U.u_debugLod.value = viewer.debug === 'lod' || viewer.debug === 'both' ? 0.5 : 0; // 'both' is for the tour (13.7)
  U.u_slopeClasses.value = viewer.toggles.slope ? 1 : 0;
  wireGroup.visible = viewer.debug === 'wireframe' || viewer.debug === 'both';
  const imagery = mapContext.resource('imagery');
  const travel = mapContext.resource('travel');
  const base = imagery?.material ?? terrainMat;
  const classes = viewer.toggles.classes && scatter.classMaterial;
  scatter.apply(viewer.toggles,terrainGroup,base);
  layers.apply(viewer.toggles,terrainGroup,classes || base,classes ? surfaceFrag : imagery ? imageryFrag : terrainFrag,travel?.mask);
  introFeaturesDirty = true;
  updateIntroFeatures();
}

export function setLook(name) {
  if (!viewer.looks[name]) throw new Error(`unknown look ${name}`);
  viewer.look = name;
  applyUniformsFromLook();
}

export function setToggles(t) {
  Object.assign(viewer.toggles, t);
  mapContext.update({imagery:viewer.toggles.imagery,travel:viewer.toggles.travel});
  applyUniformsFromLook();
  const tile = viewer.tile;
  if (viewer.toggles.scatter || viewer.toggles.classes) {
    viewer.scatterReady = scatter.ensure().then(ok => {
      if (!ok || viewer.tile !== tile) return false;
      placeInstances();
      applyUniformsFromLook();
      return true;
    }).catch(() => false);
  }
  if (viewer.toggles.layers || viewer.toggles.syntheticRoute) {
    viewer.layersReady = layers.ensure().then(ok => {
      if (!ok || viewer.tile !== tile) return false;
      applyUniformsFromLook();
      return true;
    }).catch(() => false);
  }
}

export function setDebug(mode) {
  viewer.debug = mode;
  if (mode !== 'overdraw') releaseCountTarget();
  applyUniformsFromLook();
}

export function setGroundDisc(on) {
  viewer.groundDiscEnabled = on;
  applyUniformsFromLook();
}

const entityMatrix = new THREE.Matrix4();
const entityRotation = new THREE.Quaternion();
const entityUp = new THREE.Vector3(0, 1, 0);
const fenceTilt = new THREE.Quaternion();
const fenceTiltAxis = new THREE.Vector3(0, 0, 1);
const entityPosition = new THREE.Vector3();
const entityScale = new THREE.Vector3();

function displayedEntityScale(entry) {
  return Math.min(viewer.assetScale, entry.field_scale_limit ?? Infinity);
}

function entityTransform(it, S, half, pose) {
  const e = it.entry;
  const sampleHeight = (x,z) => viewer.hud.heightAt(viewer.cpu.height,viewer.tile,x,z);
  const multiplier = pose?.displayScale ?? it.motionScale ?? displayedEntityScale(e);
  let {x, z, heading_deg} = pose ?? e;
  let height = pose ? sampleHeight(x,z) : it.yTL;
  if (e.field_anchor && !e.route?.station) {
    const [anchorX, anchorZ] = e.field_anchor;
    x = anchorX + (x - anchorX) * multiplier;
    z = anchorZ + (z - anchorZ) * multiplier;
    height = viewer.hud.heightAt(viewer.cpu.height,viewer.tile,x,z);
  }
  const yaw = Math.PI - THREE.MathUtils.degToRad(heading_deg);
  entityRotation.setFromAxisAngle(entityUp, yaw);
  entityPosition.set((x - half) / S, tableY(height) + e.hover_table_m + (pose?.clearance ?? it.motionClearance ?? it.route?.clearance ?? 0) / S,
    (z - half) / S);
  entityScale.setScalar(legacyMode ? it.tokenScale : multiplier / S);
  if (e.span_m) {
    // Seat both ends of each fence on the terrain so shared corners still meet.
    const halfSpan = e.span_m * multiplier / 2;
    const dx = Math.cos(yaw) * halfSpan, dz = -Math.sin(yaw) * halfSpan;
    const left = tableY(viewer.hud.heightAt(viewer.cpu.height,viewer.tile,x - dx,z - dz));
    const right = tableY(viewer.hud.heightAt(viewer.cpu.height,viewer.tile,x + dx,z + dz));
    const run = 2 * halfSpan / S;
    entityPosition.y = (left + right) / 2;
    fenceTilt.setFromAxisAngle(fenceTiltAxis, Math.atan2(right - left, run));
    entityRotation.multiply(fenceTilt);
    entityScale.x = Math.hypot(run, right - left) / (it.meta.bbox_m.max[0] - it.meta.bbox_m.min[0]);
  }
  return entityMatrix.compose(entityPosition, entityRotation, entityScale);
}

function writeEntityMatrix(it, S, half) {
  const matrix = entityTransform(it, S, half);
  if ((it.driving || it.survey) && !it.trafficPose) matrix.scale(entityScale.setScalar(0));
  it.mesh.setMatrixAt(it.index, matrix);
}

const trafficBounds = new THREE.Box3();
const trafficSweep = new THREE.Box3();

function fieldBounds(item, scale, half, pose) {
  return trafficBounds.copy(item.mesh.geometry.boundingBox)
    .applyMatrix4(entityTransform(item, scale, half, pose));
}

function sampleTraffic(item, seconds, state) {
  return item.survey ? surveyPose(item.survey,state,seconds,trafficTrucks,item.entry.route.phase)
    : sampleTruckRoute(item.route,seconds);
}

function spawnTraffic(item, seconds, boundsAt, obstacles) {
  const period = item.survey?.normal.period ?? item.route.period;
  for (let offset = 0; offset < period; offset += 0.5) {
    const state = {};
    const pose = sampleTraffic(item,seconds + offset,state);
    const bounds = boundsAt(pose);
    if (obstacles.every(box => !box.intersectsBox(bounds))) {
      item.trafficTime = seconds + offset;
      item.surveyState = state;
      return pose;
    }
  }
  return null;
}

function moveFieldAssets(timestampMs) {
  if (!movingFieldAssets.length || !viewer.cpu.height) return;
  fieldSceneStart ??= timestampMs;
  const elapsed = Math.max(0,(timestampMs - (fieldSceneFrame ?? timestampMs)) / 1000);
  fieldSceneFrame = timestampMs;
  const seconds = reduceFieldMotion.matches ? 0 : (timestampMs - fieldSceneStart) / 1000;
  const {table, extent_m} = viewer.tile;
  const half = extent_m / 2;
  const relief = viewer.exaggeration * viewer.rise;
  const reliefChanged = relief !== trafficRelief;
  trafficRelief = relief;
  const occupancy = new Map();
  for (const item of instances) {
    if (!item.driving && !item.survey) occupancy.set(item,fieldBounds(item,table.scale,half).clone());
  }
  for (const item of movingFieldAssets) {
    if (!item.trafficPose) continue;
    const bounds = fieldBounds(item,table.scale,half,item.trafficPose);
    // Terrain controls can change relative elevations without advancing route time.
    if (reliefChanged && [...occupancy.values()].some(box => box.intersectsBox(bounds))) {
      item.trafficPose = null;
    } else {
      occupancy.set(item,bounds.clone());
    }
  }

  const advance = reduceFieldMotion.matches ? 0 : Math.min(elapsed,0.1);
  const steps = Math.max(1,Math.ceil(advance * 30));
  for (let step = 0; step < steps; step++) {
    for (const item of movingFieldAssets) {
      if (!item.driving && !item.survey) continue;
      const boundsAt = pose => fieldBounds(item,table.scale,half,pose);
      const obstacles = [...occupancy].filter(([other]) => other !== item).map(([,box]) => box);
      const previous = item.trafficPose;
      if (!previous) {
        item.trafficPose = spawnTraffic(item,item.trafficTime ?? seconds,boundsAt,obstacles);
        if (item.trafficPose) {
          occupancy.set(item,boundsAt(item.trafficPose).clone());
          if (item.driving) item.navigation = {time:item.trafficTime};
        }
      } else if (advance && item.driving) {
        const pose = advanceTruck(item.route,previous,item.navigation,advance / steps,boundsAt,obstacles,
          {scale:table.scale,half,radius:item.footprintRadius * previous.displayScale},trafficSweep);
        if (pose !== previous) {
          item.trafficTime = item.navigation.time;
          item.trafficPose = pose;
          occupancy.get(item).copy(boundsAt(pose));
        }
      } else if (advance) {
        const time = item.trafficTime + advance / steps;
        const state = {...item.surveyState};
        const desired = sampleTraffic(item,time,state);
        const nominal = sampleTraffic(item,item.trafficTime,{...item.surveyState});
        // Keep the speed of the authored route when an earlier dodge took the unit off its centerline.
        const speedStep = Math.hypot(desired.x - nominal.x,desired.z - nominal.z) * 1.15;
        const distance = Math.hypot(desired.x - previous.x,desired.z - previous.z);
        const fraction = distance > speedStep ? speedStep / distance : 1;
        desired.x = previous.x + (desired.x - previous.x) * fraction;
        desired.z = previous.z + (desired.z - previous.z) * fraction;
        const pose = trafficStep(previous,desired,boundsAt,obstacles,trafficSweep);
        // A blocked landing can finish its timed stop while the quadrotor holds above it.
        if (pose !== previous || (item.survey && speedStep === 0)) {
          item.trafficTime = time;
          item.surveyState = state;
        }
        if (pose !== previous) {
          item.trafficPose = pose;
          occupancy.get(item).copy(boundsAt(pose));
        }
      }
    }
  }

  for (const item of movingFieldAssets) {
    const pose = item.driving || item.survey ? item.trafficPose : sampleFieldRoute(item.route,seconds);
    if (pose) {
      const {x,z,heading_deg} = pose;
      Object.assign(item.entry,{x,z,heading_deg});
      item.motionScale = pose.displayScale;
      item.motionClearance = pose.clearance;
      item.yTL = viewer.hud.heightAt(viewer.cpu.height,viewer.tile,x,z);
    }
    writeEntityMatrix(item,table.scale,half);
    item.mesh.instanceMatrix.needsUpdate = true;
  }
  if (selectedEntity?.route || selectedEntity?.survey) positionFeatureMarker(selectedEntity);
}

const reduceFieldMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

function placeEntityInstances() {
  const S = viewer.tile.table.scale;
  const half = viewer.tile.extent_m / 2;
  const touched = new Set();
  for (const it of instances) {
    writeEntityMatrix(it, S, half);
    touched.add(it.mesh);
  }
  for (const mesh of touched) {
    mesh.count = mesh.instanceMatrix.count;
    mesh.visible = benchmarkHero === null || benchmarkHero === mesh.name;
    if (benchmarkHero !== null && mesh.name === benchmarkHero) mesh.count = 1;
    mesh.instanceMatrix.needsUpdate = true;
    mesh.computeBoundingSphere();
  }
  if (selectedEntity && selectedEntity.entry.field_anchor && instances.includes(selectedEntity)) {
    positionFeatureMarker(selectedEntity);
  }
  return {S,half};
}

function placeInstances() {
  const {S,half} = placeEntityInstances();
  scatter.place(tableY, S, half);
  layers.place(tableY, S, half);
}

const ASSET_SCALE_OPTIONS = [[1,'1× · True scale'],[20,'20×'],[40,'40× · Overview'],[80,'80×']];

function setAssetScale(multiplier) {
  if (!ASSET_SCALE_OPTIONS.some(([value]) => value === multiplier)) throw new RangeError('Invalid asset display scale');
  viewer.assetScale = multiplier;
  for (const item of movingFieldAssets) {
    item.trafficPose = null;
    if (item.driving) item.route = truckRoute(item.entry.route,multiplier);
    if (item.survey) item.survey = surveyPlans(item.entry.route,multiplier);
  }
  if (fieldSceneFrame !== null) moveFieldAssets(fieldSceneFrame);
  placeEntityInstances();
}

export function setExaggeration(V) {
  if (V !== 0 && !viewer.tile.table.exaggeration_allowed.includes(V)) throw new Error(`exaggeration ${V} not allowed`);
  viewer.exaggeration = V;
  U.u_exag.value = V;
  applyTable();
}

function applyTable(k = viewer.rise, vertical = viewer.exaggeration) {
  U.u_tableFromTL.value.copy(tableFromTL(vertical, k));
  for (const g of [terrainGroup, wireGroup]) {
    g.matrix.copy(U.u_tableFromTL.value);
    g.matrixWorldNeedsUpdate = true;
    g.updateWorldMatrix(true,true);
  }
  placeInstances();
}

// ---------- profile loading (13.2 steps 5 to 8, 13.6) ----------

const gltf = new GLTFLoader();

async function loadGeometry(url, options, bytes = null) {
  bytes ??= await fetchBytes(url, options);
  const res = await gltf.parseAsync(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), '');
  res.scene.updateMatrixWorld(true);
  // keep the geometry only (13.2 step 5); node transforms are baked in
  let geom = null;
  res.scene.traverse((o) => {
    if (!o.isMesh) return;
    if (!geom) geom = o.geometry.applyMatrix4(o.matrixWorld);
    else o.geometry.dispose();
    [].concat(o.material).forEach((mat) => mat.dispose());
  });
  if (!geom) throw new Error(`${url}: no mesh`);
  return geom;
}

// Dispose the previous profile's batch and entity geometry. Textures are shared and kept (13.2 step 8).
function disposeProfile() {
  for (const g of [terrainGroup, wireGroup]) {
    for (const o of [...g.children]) {
      g.remove(o);
      if (g === terrainGroup) o.geometry.dispose();
    }
  }
  for (const o of [...entityGroup.children]) {
    if (o === discMesh) continue;
    entityGroup.remove(o);
    o.geometry.dispose();
    if (o.material !== stemMat) disposeEntityMaterial(o.material);
    o.dispose();
  }
  instances = [];
  movingFieldAssets = [];
  trafficTrucks = [];
  stems = null;
}

// One InstancedMesh per entity at the profile's entity LOD (13.2 step 6). A missing entity is skipped.
async function loadEntities(prof, tile = viewer.tile, sceneDoc = viewer.scene, options) {
  const n = prof.entity_lod;
  const byEntity = new Map();
  for (const entry of sceneDoc.instances) {
    if (!byEntity.has(entry.entity)) byEntity.set(entry.entity, []);
    byEntity.get(entry.entity).push(entry);
  }
  const entityIds = sceneDoc.fieldScene ? [...byEntity.keys()] : tile.entities;
  const loaded = await Promise.all(entityIds.map(async (id) => {
    try {
      const root = `data/entities/${id}/`;
      const alias = prof.scene_entity_descriptors?.[id];
      const meta = alias
        ? JSON.parse(new TextDecoder().decode(await matchedBytes(root, alias, {...options, sameOrigin:true})))
        : await fetchJson(root + 'entity.json', false, options);
      const lod = meta.lods.find((l) => l.n === n);
      if (meta.schema === 2) {
        const bytes = await fetchBytes(root + lod.file, alias ? {...options, sameOrigin:true} : options);
        const {geometry, material} = await loadPbrEntity(gltf, bytes, meta, lod, {scenePlacement: true});
        return {id, meta, geom: geometry, material};
      }
      const geom = await loadGeometry(root + lod.file, options);
      if (!geom.attributes.normal) geom.computeVertexNormals();
      return { id, meta, geom };
    } catch (e) {
      if (!options?.signal?.aborted) console.warn(`entity ${id} not loaded: ${e.message}`);
      return null;
    }
  }));
  const out = [];
  for (const item of loaded) {
    if (!item) continue;
    const entries = byEntity.get(item.id) || [];
    if (!entries.length) {
      item.geom.dispose();
      if (item.material) disposeEntityMaterial(item.material);
      continue;
    }
    item.geom.computeBoundingBox();
    const {min,max} = item.geom.boundingBox;
    const footprintRadius = Math.hypot(Math.max(Math.abs(min.x),Math.abs(max.x)),
      Math.max(Math.abs(min.z),Math.abs(max.z)));
    const mesh = new THREE.InstancedMesh(item.geom, item.material ?? entityMaterial(item.meta.base_color_srgb), entries.length);
    mesh.name = item.id;
    mesh.onBeforeRender = (_renderer, _scene, _camera, geometry, material) => {
      viewer.entitySubmissions.push({frameId: viewer.frameId, id: item.id, count: mesh.count,
        lod: n, revision: item.meta.revision, payloadHash: item.meta.lods.find(lod => lod.n === n).sha256,
        materialPath: material.isMeshStandardMaterial ? 'pbr' : 'raw',
        triangles: (geometry.index?.count ?? geometry.attributes.position.count) / 3 * mesh.count});
    };
    const b = item.meta.bbox_m;
    const dim = Math.max(...b.max.map((v, i) => v - b.min[i]));
    const tokenScale = item.meta.display.table_size_m / dim;
    entries.forEach((entry, index) => {
      const driving = Boolean(entry.route?.outward);
      const survey = entry.route?.survey ? surveyPlans(entry.route,viewer.assetScale) : null;
      const route = driving ? truckRoute(entry.route,viewer.assetScale)
        : entry.route?.points && !survey ? fieldRoute(entry.route) : null;
      if (route || survey) mesh.frustumCulled = false;
      out.push({mesh, index, entry:{...entry}, route, driving, survey, surveyState:{}, footprintRadius, tokenScale, yTL:0, meta:item.meta,lod:n,
        selectionId:item.id + '-' + (sceneDoc.fieldScene ? index : entry.cell?.join('-') ?? index)});
    });
  }
  return out;
}

// Ground height once per profile load: a downward ray against the loaded batches, kept in TL meters.
function findGroundHeights() {
  const ray = new THREE.Raycaster();
  const S = viewer.tile.table.scale;
  const half = viewer.tile.extent_m / 2;
  const down = new THREE.Vector3(0, -1, 0);
  const vertical = viewer.exaggeration || 1;
  applyTable(1, vertical); // rays meet the full-height surface even mid rise-in; restored below
  for (const it of instances) {
    ray.set(new THREE.Vector3((it.entry.x - half) / S, 10, (it.entry.z - half) / S), down);
    const hit = ray.intersectObjects(terrainGroup.children, false)[0];
    const yt = hit ? hit.point.y : TABLE_LIFT;
    it.yTL = (yt - TABLE_LIFT) * S / vertical + viewer.tile.height.min;
  }
  applyTable();
}

// One mesh of vertical quads, 0.6 mm wide, ground to token, turned to face the camera each frame (13.6).
function buildStems() {
  const items = instances.filter((it) => it.entry.hover_table_m > 0);
  if (!items.length) return;
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(items.length * 12), 3));
  const normals = new Float32Array(items.length * 12);
  for (let i = 1; i < normals.length; i += 3) normals[i] = 1; // up: flat shading in both looks
  g.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  const idx = [];
  items.forEach((_, i) => idx.push(4 * i, 4 * i + 1, 4 * i + 2, 4 * i + 2, 4 * i + 1, 4 * i + 3));
  g.setIndex(idx);
  const mesh = new THREE.InstancedMesh(g, stemMat, 1);
  mesh.setMatrixAt(0, new THREE.Matrix4());
  mesh.frustumCulled = false;
  mesh.name = 'stems';
  entityGroup.add(mesh);
  stems = { mesh, items };
}

function updateStems() {
  if (!stems) return;
  const pos = stems.mesh.geometry.attributes.position;
  const cam = viewer.camera.position;
  const S = viewer.tile.table.scale;
  const half = viewer.tile.extent_m / 2;
  stems.items.forEach((it, i) => {
    const x = (it.entry.x - half) / S;
    const z = (it.entry.z - half) / S;
    const y0 = tableY(it.yTL);
    const y1 = y0 + it.entry.hover_table_m;
    let dx = cam.x - x;
    let dz = cam.z - z;
    const len = Math.hypot(dx, dz) || 1;
    dx = (dx / len) * 0.0003;
    dz = (dz / len) * 0.0003;
    // half width 0.3 mm along the horizontal perpendicular to the view direction
    pos.setXYZ(4 * i, x + dz, y0, z - dx);
    pos.setXYZ(4 * i + 1, x - dz, y0, z + dx);
    pos.setXYZ(4 * i + 2, x + dz, y1, z - dx);
    pos.setXYZ(4 * i + 3, x - dz, y1, z + dx);
  });
  pos.needsUpdate = true;
}

export async function setProfile(name) {
  const prof = viewer.tile.profiles[name];
  if (!prof) throw new Error(`unknown profile ${name}`);
  const token = ++loadToken;
  bytesLoaded = viewer.textureBytesLoaded; // textures are shared and already loaded
  bytesExpected = prof.web_payload_bytes;
  showProgress();
  const aoi = viewer.tile.tile_id;
  const [geoms, ents] = await Promise.all([
    Promise.all(prof.batches.map((b) => loadGeometry(`data/${aoi}/${b.file}`))),
    loadEntities(prof),
  ]);
  const meshes = new Set(ents.map((it) => it.mesh));
  if (token !== loadToken) { // a newer switch started: drop this one
    geoms.forEach((g) => g.dispose());
    meshes.forEach((m) => { m.geometry.dispose(); disposeEntityMaterial(m.material); m.dispose(); });
    return;
  }
  installProfile(name, prof, geoms, ents);
  if (progressBar.el) progressBar.el.hidden = true;
}

function installProfile(name, prof, geoms, ents) {
  disposeProfile();
  const meshes = new Set(ents.map(it => it.mesh));
  instances = ents;
  movingFieldAssets = ents.filter(item => item.route || item.survey);
  trafficTrucks = movingFieldAssets.filter(item => item.driving);
  meshes.forEach((m) => entityGroup.add(m));

  for (const geom of geoms) {
    const mesh = new THREE.Mesh(geom, terrainMat);
    mesh.name = 'terrain';
    terrainGroup.add(mesh);
    const wire = new THREE.Mesh(geom, wireMat);
    wire.name = 'wire';
    wireGroup.add(wire);
  }
  for (const [chunk, k] of Object.entries(prof.selection)) {
    const [, cx, cz] = chunk.match(/^c(\d+)_(\d+)$/).map(Number);
    U.u_chunkLod.value[cz * 4 + cx] = k;
  }
  const maxAniso = viewer.renderer.capabilities.getMaxAnisotropy();
  const nao = U.u_nao.value;
  const aniso = Math.min(PROFILE_INFO[name]?.samples ?? 4, maxAniso);
  if (nao.anisotropy !== aniso) {
    nao.anisotropy = aniso;
    nao.needsUpdate = true;
  }
  viewer.profile = name;
  configureSceneTarget(name);
  scatter.setProfile(prof);
  setExaggeration(viewer.exaggeration);
  findGroundHeights();
  placeInstances();
  buildStems();
  applyUniformsFromLook();
}

// Per-profile facts that tile.json does not carry (class description, budget limits, look default, texture samples,
// display label). `tilepipe site` embeds them from profiles/*.toml with an esbuild define (Deviations D-08, D-09,
// D-27), so a new profile file needs no code change here. Without the define the lookups fall back to defaults.
// eslint-disable-next-line no-undef
export const PROFILE_INFO = typeof __TILEPIPE_PROFILES__ !== 'undefined' ? __TILEPIPE_PROFILES__ : {};
export const PROFILE_LOOK = Object.fromEntries(Object.entries(PROFILE_INFO).map(([n, i]) => [n, i.look]));

// Selected triangles, then declared capacity, then name. Equal adaptive selections
// must not make a laptop class masquerade as the highest-capacity profile.
export function profilesBySize(tile = viewer.tile) {
  return Object.keys(tile.profiles).sort((a, b) => tile.profiles[b].terrain_tris - tile.profiles[a].terrain_tris
    || (PROFILE_INFO[b]?.budget?.terrain_tris_max ?? 0) - (PROFILE_INFO[a]?.budget?.terrain_tris_max ?? 0)
    || (a < b ? -1 : 1));
}

// Profile names in the order of the HUD segments and the number keys: `[hud] order` of the profile file (default 0,
// lower first), then `profilesBySize`. With the committed files that is workstation, mobile_ar, integrated_laptop.
export function profileOrder(tile = viewer.tile) {
  const rank = (n) => PROFILE_INFO[n]?.order ?? 0;
  return profilesBySize(tile).sort((a, b) => rank(a) - rank(b));
}

export function profileLabel(name) {
  return PROFILE_INFO[name]?.label
    ?? name.split('_').map((w) => (w.length <= 2 ? w.toUpperCase() : w[0].toUpperCase() + w.slice(1))).join(' ');
}

// ---------- render path (13.4) ----------

function resize(rect) {
  const r = viewer.renderer;
  if (r.xr.isPresenting) return;
  const width = Math.max(1, rect?.width ?? window.innerWidth);
  const height = Math.max(1, rect?.height ?? window.innerHeight);
  r.setPixelRatio(Math.min(rect?.dpr ?? (window.devicePixelRatio || 1), 2));
  r.setSize(width, height, legacyMode);
  const size = r.getDrawingBufferSize(new THREE.Vector2());
  rt.setSize(size.x, size.y);
  countRT?.setSize(size.x, size.y);
  compositeMat.uniforms.u_viewSize.value.copy(size);
  viewer.camera.clearViewOffset();
  viewer.camera.aspect = width / height;
  viewer.camera.updateProjectionMatrix();
}

const frameObservers = new Set();

export function observeFrames(listener) {
  if (typeof listener !== 'function') throw new TypeError('Frame observer must be callable');
  frameObservers.add(listener);
  return () => frameObservers.delete(listener);
}

const drawingSize = new THREE.Vector2();
function announceFrame(timestampMs,cpuStart,mode) {
  if (!frameObservers.size) return;
  const r = viewer.renderer;
  const cpuSubmissionMs = performance.now() - cpuStart;
  const {tile,profile,committedSurface,toggles,display} = viewer;
  const {x:width,y:height} = r.getDrawingBufferSize(drawingSize);
  const sample = {
    frameId:viewer.frameId,timestampMs,cpuSubmissionMs,mode,activeSurfaceId:viewer.activeSurfaceId ?? null,
    context:{aoi:tile.tile_id,profile,generation:committedSurface?.generation ?? null,coverage:viewer.coverage ?? null},
    scene:{...viewer.sceneInfo},whole:{triangles:r.info.render.triangles,calls:r.info.render.calls},
    entities:viewer.entitySubmissions.map(record => ({...record})),
    effective:{debug:viewer.debug,baseMap:mapContext.resource('imagery') ? 'imagery' :
      toggles.classes && scatter.loaded ? 'surface' : toggles.slope ? 'slope' : 'terrain',
      overlays:{contours:toggles.contours, grid:toggles.grid, entities:toggles.entities,
        streams:toggles.layers && layers.loaded,scatter:toggles.scatter && scatter.loaded,
        state:viewer.stateSubmissionFrame === viewer.frameId,...(mapContext.resource('travel') ? {travel:true} : {})},
      display:display?.recipe?.id ?? viewer.look,
      actualSessionBlend:display?.source === 'runtime' ? display.treatment.blend : null},
    drawingBuffer:{width,height,dpr:r.getPixelRatio()},
    viewport:{width:window.innerWidth,height:window.innerHeight},
    camera:{position:viewer.camera.position.toArray(),quaternion:viewer.camera.quaternion.toArray(),
      projection:[...viewer.camera.projectionMatrix.elements],target:viewer.controls.target.toArray()},
    ...(viewer.resourceCapture ? {resources:viewer.resourceObservation} : {}),
  };
  for (const report of frameObservers) {
    try {report(sample);} catch (error) {console.error('Frame observation failed',error);}
  }
}

const evidenceObservers = new Set();
let recentEvidenceMs = 0;
let recentEvidenceKey;

function observeSceneEvidence(listener) {
  evidenceObservers.add(listener);
  return () => evidenceObservers.delete(listener);
}

function reportSceneEvidence() {
  if (!evidenceObservers.size || viewer.coverage !== 'settled' || performance.now() - recentEvidenceMs < 100) return;
  const {tile,profile,activeSurfaceId,camera,controls,exaggeration} = viewer;
  // The renderer presents the new surface before the workbench commits it.
  // Wait for that commit before recording the deduplication key.
  if (viewer.workbench?.getState().renderedContext?.activeSurfaceId !== activeSurfaceId) return;
  const model = PROFILE_INFO[profile]?.projection;
  const data = tile.profiles[profile];
  const limits = PROFILE_INFO[profile]?.budget;
  const distance = Math.max(camera.position.distanceTo(controls.target),0.01);
  const bound = model ? Math.atan(data.e_star_m * exaggeration / tile.table.scale / distance) * 180/Math.PI * model.ppd : null;
  const measured = Number.isFinite(bound);
  const {triangles,calls} = viewer.renderer.info.render;
  const key = [activeSurfaceId,triangles,calls,measured ? bound.toFixed(2) : null,distance.toFixed(2),exaggeration].join('/');
  if (key === recentEvidenceKey) {
    recentEvidenceMs = performance.now();
    return;
  }
  recentEvidenceKey = key;
  const warning = measured && bound > 4;
  const nearText = distance.toFixed(2) + ' m focal distance · ' + exaggeration.toFixed(1) + '× exaggeration';
  const quality = measured ? {tone:warning?'warning':'neutral',
    label:(warning?'Quality warning · ':'Quality · ') + bound.toFixed(2) + ' px',
    detail:'Calculated focal-depth bound · ' + nearText + ' · 4 px boundary · nominal source bound ' +
      data.error_px_nominal.toFixed(2) + ' px at ' + model.distance_m + ' m · configured target ' + model.target_px + ' px'}
    : {tone:'unavailable',label:'Quality projection unavailable'};
  const resourceWarning = limits && (triangles > limits.frame_tris_max || calls > limits.draw_calls_max);
  const resources = {tone:resourceWarning?'warning':'neutral',
    label:triangles.toLocaleString('en-US') + ' triangles',
    detail:calls + ' draws · whole Web frame · ' + (limits ? 'caps ' + limits.frame_tris_max.toLocaleString('en-US') +
      ' tris / ' + limits.draw_calls_max + ' draws' : 'caps unavailable')};
  const receipt = {activeSurfaceId,resources,quality,device:{tone:'unavailable',label:'Device timing unmeasured'}};
  for (const listener of evidenceObservers) listener(receipt);
  // Space actual publications. RAF time can precede the DOM update by a varying interval.
  recentEvidenceMs = performance.now();
}

function frame(timestampMs,xrFrame) {
  const cpuStart = frameObservers.size ? performance.now() : 0;
  const r = viewer.renderer;
  viewer.frameId++;
  viewer.entitySubmissions = [];
  const cam = viewer.camera;
  updateIntro(timestampMs);
  updateMapDissolve(timestampMs);
  moveFieldAssets(timestampMs);
  if (r.xr.isPresenting) {
    travelLabels?.hide();
    if (xrFrame && viewer.immersive) renderImmersive(r,cam,xrFrame,timestampMs,cpuStart);
    return;
  }
  if (viewer.immersive) return;
  if (selectionOrbitTransition) {
    const {from,to,start,returning} = selectionOrbitTransition;
    const progress = Math.min(1,Math.max(0,(timestampMs-start)/1120));
    viewer.controls.target.lerpVectors(from,to,progress**3);
    if (progress === 1) {
      selectionOrbitTransition = null;
      if (returning) {
        mapOrbitTarget = null;
      }
    }
  }
  viewer.controls.update();
  if (!viewer.tile || !viewer.look) return;
  keepOverviewCameraAboveTerrain();
  radar.tick(timestampMs, viewer.toggles.radar,
    [...(entityGroup.visible ? entityGroup.children : []), ...(scatter.group.visible ? scatter.group.children : [])],
    !document.hidden && (legacyMode || !viewer.workbench || viewer.workbench.isSceneVisible()) && viewer.debug !== 'overdraw',
    viewer.radarSpeed ?? 1, legacyMode ? 1 : introFrame.feature(5));
  if (!legacyMode && viewer.workbench && !viewer.workbench.isSceneVisible() &&
      viewer.activeSurfaceId === viewer.frameSurface?.id && !frameObservers.size && !viewer.resourceCapture) {
    travelLabels?.hide();
    reportSceneEvidence();
    return;
  }
  cam.updateMatrixWorld();
  updateStreamingPriority();
  updateStems();
  layers.tick(performance.now()); // D-26 track replay
  if (viewer.debug === 'overdraw') {
    travelLabels?.hide();
    overdrawFrame();
    announceFrame(timestampMs,cpuStart,'overdraw');
    if (viewer.onFrame) viewer.onFrame();
    return;
  }
  r.info.reset();
  const resourceCapture = viewer.resourceCapture;
  resourceCapture?.beginFrame(rendererResources());
  const timer = viewer.gpuTimer;
  timer?.begin();
  try {
    r.setRenderTarget(rt);
    r.clear(true,true,false);
    r.render(scene,cam);
    viewer.sceneInfo = {triangles:r.info.render.triangles,calls:r.info.render.calls};
    r.setRenderTarget(null);
    r.render(compositeScene,compositeCam);
  } finally {
    timer?.end();
  }
  finishResourceFrame(resourceCapture);
  // Hand the frame's commands to the GPU now, for every user. The bench's timer query did this as a side effect, so
  // without it the bench paced frames better than a user's page did (X7).
  r.getContext().flush();
  if (!legacyMode && viewer.activeSurfaceId !== viewer.frameSurface?.id) {
    viewer.frameSurface = {id:viewer.activeSurfaceId,frameId:viewer.frameId,time:performance.now(),
      coverage:viewer.coverage};
    viewer.firstSurfaceFrame ??= viewer.frameSurface;
    window.dispatchEvent(new Event('terrain-surface-presented'));
  }
  announceFrame(timestampMs,cpuStart,'scene');
  viewer.workbench?.positionSelection(timestampMs);
  const routes = mapContext.resource('travel')?.features;
  if (routes) travelLabels?.draw({routes,camera:cam,terrain:terrainGroup.matrixWorld,heightGrid:viewer.cpu.height,
    extent:viewer.tile.extent_m,scale:viewer.tile.table.scale,
    viewport:viewer.debug === 'none' && !document.hidden ? viewer.workbench?.getMapLabelViewport?.() : null});
  if (viewer.onFrame) viewer.onFrame();
  reportSceneEvidence();
}

// ---------- rise-in (P1.6) ----------

// 1.2 s ease-out of the table's vertical scale from 0 to 1 on first load. Skipped for bench, probe, and reduced
// motion, so measurements see the final transform. It ends on exactly 1, which restores the plain transform.
function riseEnabled() {
  const q = new URLSearchParams(location.search);
  return q.get('bench') !== '1' && q.get('probe') !== '1'
    && !window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function startRise() {
  viewer.risen = new Promise((resolve) => {
    const t0 = performance.now();
    const tick = (now) => {
      const t = Math.max(0, now - t0) / RISE_MS;
      viewer.rise = t >= 1 ? 1 : 1 - (1 - t) ** 3;
      applyTable();
      if (t >= 1) resolve(now - t0);
      else requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
}

// ---------- overdraw (P1.3) ----------

// Draw terrain batches and entities with the count materials into `target`. Depth test is off, so every
// front-facing fragment the rasterizer emits is counted (an upper bound: early depth rejection is not modeled).
// The wireframe and the ground disc are left out.
function countPass(target) {
  const r = viewer.renderer;
  const swaps = [];
  for (const o of terrainGroup.children) swaps.push([o, o.material, odTerrainMat]);
  for (const o of entityGroup.children) swaps.push([o, o.material, o.material.side === THREE.DoubleSide ? odStemMat : odEntityMat]);
  for (const o of scatter.group.children) swaps.push([o, o.material, odEntityMat]);
  for (const [o, , m] of swaps) o.material = m;
  const keep = { wire: wireGroup.visible, disc: discMesh.visible, color: r.getClearColor(new THREE.Color()),
    alpha: r.getClearAlpha() };
  wireGroup.visible = false;
  discMesh.visible = false;
  const keepReplay = replayMarker.visible;
  replayMarker.visible = false;
  const keepLayers = layers.group.visible; // D-26: the track marker point is left out, like the wireframe
  layers.group.visible = false;
  r.setClearColor(0x000000, 0);
  r.setRenderTarget(target);
  r.clear(true, true, false);
  r.render(scene, viewer.camera);
  r.setRenderTarget(null);
  r.setClearColor(keep.color, keep.alpha);
  wireGroup.visible = keep.wire;
  discMesh.visible = keep.disc;
  layers.group.visible = keepLayers;
  replayMarker.visible = keepReplay;
  for (const [o, m] of swaps) o.material = m;
}

function readOverdraw() {
  const { width, height } = countRT;
  const px = new Uint8Array(width * height * 4);
  viewer.renderer.readRenderTargetPixels(countRT, 0, 0, width, height, px);
  let fragments = 0;
  let covered = 0;
  for (let i = 0; i < px.length; i += 4) {
    fragments += px[i];
    if (px[i]) covered += 1;
  }
  return { mean_overdraw: covered ? Math.round((fragments / covered) * 1e6) / 1e6 : 0, fragments,
    covered_px: covered, width, height };
}

// Mean overdraw at the current camera: fragments shaded per covered pixel.
export function measureOverdraw() {
  ensureCountTarget();
  try {
    countPass(countRT);
    return readOverdraw();
  } finally {
    if (viewer.debug !== 'overdraw') releaseCountTarget();
  }
}

function overdrawFrame() {
  const r = viewer.renderer;
  ensureCountTarget();
  r.info.reset();
  countPass(countRT);
  viewer.sceneInfo = { triangles: r.info.render.triangles, calls: r.info.render.calls };
  r.setRenderTarget(null);
  r.render(heatScene, compositeCam);
  if (overdrawFrames++ % OVERDRAW_READ_EVERY === 0) viewer.overdrawLive = readOverdraw();
}

async function loadRoom() {
  try {
    const res = await fetch(new URL('assets/room.jpg',projectBase));
    if (!res.ok) return;
    const bmp = await createImageBitmap(await res.blob(), { imageOrientation: 'flipY' });
    const tex = new THREE.Texture(bmp);
    tex.colorSpace = THREE.SRGBColorSpace; // decoded to linear by the sampler
    tex.flipY = false;
    tex.generateMipmaps = false;
    tex.minFilter = THREE.LinearFilter;
    tex.needsUpdate = true;
    compositeMat.uniforms.u_bg.value = tex;
    compositeMat.uniforms.u_bgSize.value.set(bmp.width, bmp.height);
    compositeMat.uniforms.u_hasBg.value = 1;
  } catch (e) {
    console.warn(`room.jpg not used: ${e.message}`);
  }
}

function configureSceneTarget(profile) {
  const ok = viewer.renderer.getDrawingBufferSize(new THREE.Vector2());
  const cap = PROFILE_INFO[profile]?.budget?.texture_bytes_max ?? 33554432;
  const compact = cap <= 33554432;
  const samples = compact ? 0 : 4;
  // WebGL encodes the mobile color attachment as sRGB and decodes it on
  // sampling. The composite still operates in linear light with 8-bit alpha.
  const storage = compact && !legacyMode ? 'srgb8_alpha8' : 'rgba16f';
  if (rt?.samples === samples && viewer.renderTargetRecipe?.colorFormat === storage) return;
  const previous = rt;
  rt = new THREE.WebGLRenderTarget(ok.x, ok.y, {
    type:storage === 'srgb8_alpha8' ? THREE.UnsignedByteType : THREE.HalfFloatType,
    colorSpace:storage === 'srgb8_alpha8' ? THREE.SRGBColorSpace : THREE.LinearSRGBColorSpace,
    format:THREE.RGBAFormat,
    samples,
    depthBuffer: true,
    depthTexture: new THREE.DepthTexture(ok.x, ok.y, THREE.UnsignedShortType),
    stencilBuffer: false,
    minFilter: THREE.NearestFilter,
    magFilter: THREE.NearestFilter,
    generateMipmaps: false,
  });
  if (compositeMat) compositeMat.uniforms.u_scene.value = rt.texture;
  previous?.dispose();
  viewer.renderTargetRecipe = {colorFormat:storage,depthFormat:'depth16',samples};
}

function ensureCountTarget() {
  if (countRT) return;
  const ok = viewer.renderer.getDrawingBufferSize(new THREE.Vector2());
  countRT = new THREE.WebGLRenderTarget(ok.x, ok.y, {
    type: THREE.UnsignedByteType,
    format: THREE.RGBAFormat,
    depthBuffer: false,
    stencilBuffer: false,
    minFilter: THREE.NearestFilter,
    magFilter: THREE.NearestFilter,
    generateMipmaps: false,
  });
  heatScene.children[0].material.uniforms.u_count.value = countRT.texture;
}

function releaseCountTarget() {
  if (!countRT) return;
  viewer.renderer.setRenderTarget(null);
  countRT.dispose();
  countRT = null;
  heatScene.children[0].material.uniforms.u_count.value = null;
}

function buildPasses() {
  configureSceneTarget(null);

  const tri = new THREE.BufferGeometry();
  tri.setAttribute('position', new THREE.BufferAttribute(new Float32Array([-1, -1, 0, 3, -1, 0, -1, 3, 0]), 3));
  compositeMat = rawMaterial(compositeVert, compositeFrag, {
    u_scene: { value: rt.texture },
    u_bg: { value: null },
    u_additive: { value: 0 },
    u_alphaBlend: { value: 0 },
    u_hasBg: { value: 0 },
    u_bgGain: { value: 0 },
    u_displayGain: { value: 1 },
    u_viewSize: { value: new THREE.Vector2(1, 1) },
    u_bgSize: { value: new THREE.Vector2(1, 1) },
    u_gradTop: { value: vec3Linear(GRADIENT_TOP) },
    u_gradBottom: { value: vec3Linear(GRADIENT_BOTTOM) },
  }, { depthTest: false, depthWrite: false });
  const quad = new THREE.Mesh(tri, compositeMat);
  quad.frustumCulled = false;
  compositeScene = new THREE.Scene();
  compositeScene.add(quad);
  compositeCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);

  // overdraw (P1.3): additive one-per-fragment count, then a heat ramp to the screen
  const count = { blending: THREE.CustomBlending, blendEquation: THREE.AddEquation, blendSrc: THREE.OneFactor,
    blendDst: THREE.OneFactor, depthTest: false, depthWrite: false };
  odTerrainMat = rawMaterial(terrainVert,overdrawCountFrag,{},count);
  odEntityMat = rawMaterial(entityVert,overdrawCountFrag,{},count);
  odStemMat = rawMaterial(entityVert,overdrawCountFrag,{},
    { ...count, side: THREE.DoubleSide });
  const heat = new THREE.Mesh(tri, rawMaterial(compositeVert, overdrawHeatFrag, { u_count: { value: null } },
    { depthTest: false, depthWrite: false }));
  heat.frustumCulled = false;
  heatScene = new THREE.Scene();
  heatScene.add(heat);

  // polygon offset pushes the surface back so the wireframe lines win the depth test
  terrainMat = rawMaterial(terrainVert, terrainFrag, U, {
    polygonOffset:true, polygonOffsetFactor:1, polygonOffsetUnits:1, xrOutput:true,
  });
  wireMat = rawMaterial(terrainVert, lineFrag, {
    u_color: { value: vec3Linear(ACCENT) },
    u_alpha: { value: 0.35 },
  }, {wireframe:true,transparent:true,blending:THREE.NormalBlending,depthWrite:false,xrOutput:true});
  stemMat = entityMaterial('#000000', { side: THREE.DoubleSide });

  // Ground disc, opaque look only (13.3): flat, normal up, so the entity shader returns its color unchanged.
  const disc = new THREE.CircleGeometry(1.5, viewer.groundDisc.tris).rotateX(-Math.PI / 2);
  discMesh = new THREE.InstancedMesh(disc, entityMaterial(GROUND_DISC), 1);
  discMesh.setMatrixAt(0, new THREE.Matrix4());
  discMesh.name = 'ground_disc';
  featureMarker = new THREE.Mesh(new THREE.RingGeometry(0.018,0.021,36).rotateX(-Math.PI / 2),
    new THREE.MeshBasicMaterial({color:'#92e2eb',depthWrite:false,polygonOffset:true,polygonOffsetFactor:-2}));
  featureMarker.name = 'selected_scene_feature';
  featureMarker.visible = false;
  replayMarker = new THREE.Mesh(new THREE.SphereGeometry(0.008,12,8),
    new THREE.MeshBasicMaterial({color:'#82aee2',toneMapped:false}));
  replayMarker.name = 'replay_state_marker';
  replayMarker.onBeforeRender = () => {viewer.stateSubmissionFrame = viewer.frameId;};
  replayMarker.visible = false;
  tableSpace.add(featureMarker,replayMarker);
  discMesh.frustumCulled = false;
  discMesh.renderOrder = -1;
  tableSpace.add(discMesh);
}

// ---------- workbench renderer bridge ----------

async function payloadDigest(value) {
  const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : value;
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))]
    .map(byte => byte.toString(16).padStart(2, '0')).join('');
}

async function matchedBytes(root, descriptor, options) {
  if (!descriptor || !/^[a-zA-Z0-9_.-]+$/.test(descriptor.file) || !/^[a-f0-9]{64}$/.test(descriptor.sha256)) {
    throw new Error('Invalid scene asset descriptor');
  }
  const bytes = await fetchBytes(root + descriptor.file, options);
  if ((descriptor.bytes != null && bytes.byteLength !== descriptor.bytes) || await payloadDigest(bytes) !== descriptor.sha256) {
    throw new Error('Scene asset identity mismatch');
  }
  return bytes;
}

async function loadMapLayer(kind,tile,descriptor,signal) {
  const root = `data/${tile.tile_id}/`;
  const bytes = await matchedBytes(root,{...descriptor,file:descriptor.url},{signal,track:false,sameOrigin:true});
  signal.throwIfAborted();
  if (kind === 'travel') {
    const features = decodeTravel(bytes,tile.extent_m,descriptor.counts);
    const mask = features.length ? rasterizeTravel(features,TRAVEL_MASK_SIZE,tile.extent_m) : null;
    return {features,mask};
  }

  const bitmap = await createImageBitmap(new Blob([bytes],{type:'image/jpeg'}),{
    imageOrientation:'none',premultiplyAlpha:'none',colorSpaceConversion:'none',
  });
  if (signal.aborted || bitmap.width !== descriptor.width || bitmap.height !== descriptor.height ||
      bitmap.width > viewer.renderer.capabilities.maxTextureSize) {
    bitmap.close();
    signal.throwIfAborted();
    throw new Error('Photograph dimensions do not match this terrain.');
  }
  const texture = new THREE.Texture(bitmap);
  Object.assign(texture,{colorSpace:THREE.SRGBColorSpace,flipY:false,generateMipmaps:false,
    minFilter:THREE.LinearFilter,magFilter:THREE.LinearFilter,needsUpdate:true});
  const material = rawMaterial(terrainVert,imageryFrag,{...U,u_imagery:{value:texture}},
    {xrOutput:true,polygonOffset:true,polygonOffsetFactor:1,polygonOffsetUnits:1});
  return {material,dispose() {
    layers.removeVariant(material);
    material.dispose();
    const release = () => {texture.dispose(); bitmap.close();};
    if (shownTile === tile.tile_id && (shownMode === 3 || mapWeights.w > 0)) {
      releasePhoto?.();
      dissolveMaterial.uniforms.u_imagery.value = texture;
      releasePhoto = release;
    } else release();
  }};
}

function dissolveInstances(all) {
  for (const mesh of new Set(all.map(item => item.mesh))) {
    mesh.geometry.dispose();
    disposeEntityMaterial(mesh.material);
    mesh.dispose();
  }
}

async function stageScene({tile, sceneDoc, prof, aoi, batches, textures, includeEntities}, signal) {
  const root = `data/${aoi}/`;
  const options = {signal, track:false};
  const staged = {geometries:[],entities:[],textures:{},cpu:{},
    encodedBytes:[...batches,...textures].reduce((total,item) => total + item.bytes,0)};
  const results = await Promise.allSettled([
    ...batches.map(async (descriptor,index) => {
      staged.geometries[index] = await loadGeometry(root + descriptor.file, options, await matchedBytes(root, descriptor, options));
    }),
    ...textures.map(async descriptor => {
      const bytes = await matchedBytes(root, descriptor, options);
      staged.textures[descriptor.id] = makeDataTexture(descriptor, bytes);
      staged.cpu[descriptor.id] = {data:bytes.subarray(0, descriptor.width * descriptor.height * BYTES_PER_TEXEL[descriptor.format]),
        width:descriptor.width, height:descriptor.height, cellM:tile.extent_m / descriptor.width};
    }),
    ...(includeEntities ? [loadEntities(prof,tile,sceneDoc,options).then(value => {
      staged.entities = value;
      const records = new Set(value.map(item => item.meta));
      for (const descriptor of records) staged.encodedBytes += descriptor.lods.find(lod => lod.n === prof.entity_lod).bytes;
    })] : []),
  ]);
  const failure = results.find(result => result.status === 'rejected');
  if (failure || signal.aborted) {
    disposeStagedScene(staged);
    if (failure) throw failure.reason;
    signal.throwIfAborted();
  }
  return staged;
}

function disposeStagedScene(staged) {
  if (!staged) return;
  staged.geometries.forEach(geometry => geometry.dispose());
  Object.values(staged.textures).forEach(texture => texture.dispose());
  dissolveInstances(staged.entities);
}

function attachWorkbenchScene(tile, sceneDoc, name, prof, stage, coverage, generation, signal) {
  const oldTile = viewer.tile;
  const oldHeight = U.u_height.value;
  const oldNao = U.u_nao.value;
  replayMarker.visible = false;
  currentReplay = null;
  Object.assign(viewer, {tile, scene:sceneDoc, validation:null, cpu:stage.cpu, coverage,
    textureBytesLoaded:Object.values(stage.textures).reduce((sum,tex) =>
      sum + tex.mipmaps.reduce((bytes,level) => bytes + level.data.length,0),0),
    encodedProfileBytes:stage.encodedBytes});
  if (oldTile?.tile_id !== tile.tile_id) {
    fieldSceneStart = null;
    fieldSceneFrame = null;
    viewer.exaggeration = tile.table.exaggeration_default;
    introMotion.begin(tile.tile_id,!autoIntro || introPreference.matches);
    introFrame = introMotion.tick(performance.now());
    viewer.rise = introFrame.rise;
  }
  if (coverage === 'settled') introMotion.entitiesReady();
  U.u_height.value = stage.textures.height;
  U.u_nao.value = stage.textures.nao;
  U.u_hMin.value = tile.height.min;
  U.u_hMax.value = tile.height.max;
  U.u_extent.value = tile.extent_m;
  U.u_gridOffset.value.set(tile.origin.E0 % 1000, tile.origin.N_top % 1000);
  scatter.setTile(tile);
  layers.setTile(tile);
  mapContext.setContext(tile,generation,signal);
  installProfile(name, prof, stage.geometries, stage.entities);
  oldHeight?.dispose();
  oldNao?.dispose();
}

function sceneItems(tile, entities = instances) {
  const items = new Map();
  const names = new Map();
  const counts = new Map();
  const ordinals = new Map();
  for (const {selectionId,meta,entry} of entities) {
    const name = assetDisplayName(entry.entity,meta.title ?? meta.name);
    names.set(selectionId,name);
    counts.set(name,(counts.get(name) ?? 0) + 1);
  }
  for (const item of entities) {
    const {selectionId,meta,entry,yTL,lod} = item;
    const name = names.get(selectionId);
    const ordinal = (ordinals.get(name) ?? 0) + 1;
    ordinals.set(name,ordinal);
    const variant = meta.lods.find(row => row.n === lod);
    const dimensions = meta.bbox_m.max.map((value,index) => (value-meta.bbox_m.min[index]).toFixed(2)).join(' × ');
    const technicalFacts = [['Placement',entry.placement_label ?? 'Synthetic scene placement'],['Source dimensions',dimensions+' m']];
    if (meta.revision != null) technicalFacts.push(['Asset revision',String(meta.revision)]);
    if (Number.isInteger(lod)) technicalFacts.push(['Scene mesh','LOD '+lod]);
    if (Number.isInteger(variant?.tris)) technicalFacts.push(['Scene mesh triangles',variant.tris.toLocaleString('en-US')]);
    const source = [meta.provenance?.creator,meta.provenance?.license ?? meta.authoring?.license ?? meta.license].filter(Boolean).join(' · ');
    const listLabel = counts.get(name) > 1 ? `${name} ${ordinal} of ${counts.get(name)}` : name;
    const details = {name:listLabel,assetName:name,assetId:entry.entity,
      type:meta.class ?? 'Scene entity', coordinates:`${entry.route ? 'Route start · ' : ''}E ${(tile.origin.E0 + entry.x).toFixed(1)} m · N ${(tile.origin.N_top - entry.z).toFixed(1)} m · ${yTL.toFixed(1)} m NAVD88`,
      source:source || 'Tile-local placement',technicalFacts};
    const placed = {id:selectionId,origin:'public',revision:meta.revision,details,listLabel};
    items.set(selectionId,placed);
    if (!items.has(entry.entity)) items.set(entry.entity,{...placed,id:entry.entity,aliasOf:selectionId});
  }
  return [...items.values()];
}

function makeReplayContext(tile) {
  return {aoiId:tile.tile_id,crs:'EPSG:' + tile.crs.epsg,verticalDatum:'NAVD88',
    bounds:{x:[0,tile.extent_m],y:[tile.height.min,tile.height.max],z:[0,tile.extent_m]}};
}

function rendererResources() {
  const renderer = viewer.renderer;
  // The cached Surface mask can stay resident after switching to another base map.
  const classes = scatter.classMaterial?.uniforms.u_class.value;
  return Object.freeze({renderer,scene,terrainGroup,wireGroup,entityGroup,scatterGroup:scatter.group,layersGroup:layers.group,
    disc:discMesh,selectionMarker:featureMarker,replayMarker,xrGroup:viewer.immersive?.group ?? null,
    sceneTarget:rt,overdrawTarget:countRT ?? null,compositeScene,heatScene,
    backdrops:Object.freeze(compositeMat?.uniforms.u_bg.value ? [compositeMat.uniforms.u_bg.value] : []),
    detailTextures:Object.freeze(classes ? [classes] : []),xrLayer:renderer?.xr.isPresenting ? renderer.xr.getBaseLayer() : null,
    committedSurface:viewer.committedSurface ?? null});
}

function finishResourceFrame(capture) {
  if (!capture) return;
  const {toggles} = viewer;
  viewer.resourceObservation = capture.endFrame(rendererResources(),{
    encodedProfileBytes:(viewer.encodedProfileBytes ?? viewer.tile.profiles[viewer.profile].web_payload_bytes) +
      mapContext.encodedBytes + layers.encodedBytes,
    terrainSamples:2 + Number(Boolean(mapContext.resource('imagery') || toggles.classes && scatter.classMaterial)) + layers.samples,
  });
}

async function loadWorkbenchAnalysis(reference,{signal}) {
  const tile = viewer.tile;
  if (!tile || viewer.coverage !== 'settled' || tile.tile_id !== reference.aoi ||
      tile.terrain_geometry?.grid_sha256 !== reference.sha256) throw new Error('Source grid is not active');
  const root = `data/${tile.tile_id}/`;
  const analysis = await loadSourceAnalysis({tile,signal,
    fetchDescriptor:() => fetchJson(root + 'source-grid.json',false,{signal,track:false}),
    fetchPayload:descriptor => matchedBytes(root,descriptor,{signal,track:false}),
  });
  if (viewer.tile?.tile_id !== reference.aoi) throw new Error('Source grid was superseded');
  return analysis;
}

function workbenchStation(item,context) {
  if (!item || context?.activeSurfaceId !== viewer.activeSurfaceId || viewer.coverage !== 'settled') return null;
  const instance = instances.find(row => row.selectionId === item.id || row.entry.entity === item.id);
  return instance ? {x:instance.entry.x,z:instance.entry.z,label:item.details?.name ?? item.id} : null;
}

function contentTextureEstimate() {
  const inventory = createResourceInventory();
  try {
    const observation = inventory.snapshot(rendererResources());
    if (observation.status !== 'current') return undefined;
    const bytes = observation.textures.filter(row => row.scope !== 'overhead')
      .reduce((total,row) => total + textureResidency(row),0);
    return bytes.toLocaleString('en-US') + ' B content texture estimate at commit';
  } catch {
    return undefined;
  } finally {
    inventory.dispose();
  }
}

function describeContext(tile,aoi,activeSurfaceId,coverage,{generation,transfers,encoded,selectionError,residentBytes}={}) {
  const error = 'Overview approximation. Site measurements require settled terrain.';
  const received = transfers?.();
  const bytes = value => value.toLocaleString('en-US') + ' B';
  return {
    layers:{streams:tile.layers ? {state:'available'} : {state:'unavailable', reason:'Stream data unavailable for this place'},
      scatter:tile.scatter ? {state:'available'} : {state:'unavailable', reason:'Scatter data unavailable for this place'},
      imagery:{state:tile.map_context?.imagery ? 'available' : 'unavailable'},
      travel:{state:tile.map_context?.travel ? 'available' : 'unavailable'}},
    provenance:{sourceDate:tile.source?.acquisition_utc?.slice(0,10),retrieved:tile.source?.retrieved_utc?.slice(0,10),
      product:tile.source?.product,horizontalCrs:tile.crs?.epsg ? 'EPSG:' + tile.crs.epsg : 'UTM',
      horizontalUnits:'Metres',verticalDatum:tile.crs.vertical_datum,verticalUnits:'Metres',cellSpacing:tile.cell_m + ' m',
      noDataPolicy:'A missing source triangle makes the segment result indeterminate.',
      transformHistory:'DEM reprojected into UTM by bilinear resampling; canonical grid uses cell centres and NE–SW triangles.',
      sourceUncertainty:tile.source?.vertical_uncertainty_basis && Number.isFinite(tile.source?.vertical_uncertainty_m) ?
        tile.source.vertical_uncertainty_m + ' m' : 'Unknown',
      coordinateCheck:tile.crs.epsg === 32600 + tile.crs.zone && [10,11].includes(tile.crs.zone) ?
        'Independent zone and MGRS fixtures check horizontal conversion within 2 m of the decoded 1 m cell centre.' : undefined,
      meshApproximation:tile.terrain_geometry?.version,
      sourceGrid:tile.terrain_geometry ? `data/${aoi}/source-grid.json` : null},
    comparisonContext:{aoi,generation,activeSurfaceId},
    comparisons:Object.entries(tile.profiles).map(([profile,item]) => {
      const {budget,projection} = PROFILE_INFO[profile] ?? {};
      return {profile,triangles:item.terrain_tris,encodedBytes:item.web_payload_bytes,
        error:item.error_px_nominal,target:projection?.target_px,drawLimit:budget?.draw_calls_max,
        textureLimit:budget?.texture_bytes_max};
    }),
    analysisReference:coverage === 'settled' && tile.terrain_geometry ?
      {aoi,sha256:tile.terrain_geometry.grid_sha256} : null,
    replayContext:makeReplayContext(tile),
    evidence:{activeSurfaceId,quality:{tone:coverage === 'settled' ? 'neutral' : 'warning',
      label:coverage === 'settled' ? 'Terrain settled' : 'Overview terrain', detail:coverage === 'settled' ? null : error},
      device:{tone:'unavailable',label:'Device timing unmeasured'}},
    streaming:{activeSurfaceId,coverage,boundary:'Published source extent',
      receivedBytes:received == null ? 'Observed completed terrain transfers unavailable' :
        bytes(received) + ' · completed same-origin terrain transfers observed',
      encodedSelectionBytes:Number.isFinite(encoded) ? bytes(encoded) + ' · selected encoded geometry and data textures' : undefined,
      residentBytes,
      selectionError:Number.isFinite(selectionError) ? selectionError.toFixed(2) +
        (coverage === 'settled' ? ' px · nominal selected surface bound' : ' px · nominal overview bound') : undefined},
  };
}

const chunkScheduler = new ChunkScheduler({
  async load(descriptor, {signal}) {
    const root = `data/${descriptor.aoiId}/`;
    const options = {signal,track:false};
    const bytes = await matchedBytes(root,descriptor,options);
    return loadGeometry(root + descriptor.file,options,bytes);
  },
  dispose:geometry => geometry.dispose(),
});
let retryRefinement;
let streamingPriority;

function identityRow({id,k,sha256,edge_sha256}) {
  if (!/^c[0-3]_[0-3]$/.test(id) || !Number.isSafeInteger(k) || k < 0 || !/^[a-f0-9]{64}$/.test(sha256) ||
      edge_sha256?.length !== 4 || edge_sha256.some(edge => !/^[a-f0-9]{64}$/.test(edge))) {
    throw new Error('Invalid committed chunk manifest');
  }
  return {id,k,sha256,edge_sha256};
}

function matchEdges(entries) {
  const rows = new Map(entries.map(entry => [entry.id,identityRow(entry)]));
  if (rows.size !== 16 || entries.length !== 16) throw new Error('Terrain coverage inventory is incomplete');
  for (const row of rows.values()) {
    const [,x,z] = row.id.match(/^c([0-3])_([0-3])$/).map(Number);
    const right = rows.get(`c${x+1}_${z}`);
    const below = rows.get(`c${x}_${z+1}`);
    if ((right && row.edge_sha256[1] !== right.edge_sha256[3]) ||
        (below && row.edge_sha256[2] !== below.edge_sha256[0])) throw new Error('Committed chunk edge mismatch');
  }
  return [...rows.values()].sort((a,b) => a.id.localeCompare(b.id,'en-US'));
}

async function surfaceIdentity(request,coverage,chunks,textures) {
  const record = {aoi:request.aoi,profile:request.contentProfile,generation:request.generation,
    coverage,chunks:matchEdges(chunks),textures:textures.map(row => row.sha256)};
  return {...record,active_surface_id:await payloadDigest(JSON.stringify(record))};
}

function afterSurfaceFrame(activeSurfaceId,signal) {
  if (signal.aborted) return Promise.resolve();
  return new Promise(resolve => {
    let animation;
    let afterPaint;
    const unlock = () => {
      if (animation !== undefined) cancelAnimationFrame(animation);
      if (afterPaint !== undefined) clearTimeout(afterPaint);
      window.removeEventListener('terrain-surface-presented',match);
      signal.removeEventListener('abort',unlock);
      resolve();
    };
    const match = () => {
      if (viewer.frameSurface?.id !== activeSurfaceId || animation !== undefined) return;
      // The event is raised in the drawing callback. Leave the next paint callback
      // and its observers before starting canonical transfers.
      animation = requestAnimationFrame(() => { afterPaint = setTimeout(unlock,0); });
    };
    signal.addEventListener('abort',unlock,{once:true});
    window.addEventListener('terrain-surface-presented',match);
    match();
  });
}

function chunkPriority(chunk) {
  const groupCenter = chunk.aabb.min.map((value,index) => (value + chunk.aabb.max[index])/2);
  const world = new THREE.Vector3(...groupCenter).applyMatrix4(tableFromTL(viewer.exaggeration));
  const point = world.clone().project(viewer.camera);
  const onScreen = Math.abs(point.x) <= 1 && Math.abs(point.y) <= 1 && point.z >= -1 && point.z <= 1;
  return (onScreen ? 100 : 0) - world.distanceTo(viewer.controls.target);
}

function updateStreamingPriority() {
  const task = streamingPriority;
  if (!task || chunkScheduler.snapshot().queued < 2) return;
  const {camera} = viewer;
  const pose = [...camera.matrixWorld.elements,...camera.projectionMatrix.elements,viewer.exaggeration];
  if (task.pose?.every((value,index) => value === pose[index])) return;
  task.pose = pose;
  chunkScheduler.reprioritize(task.context,new Map(task.chunks.map(chunk => [chunk.id,chunkPriority(chunk)])));
}

async function stageChunks(request,tile,prof,selected,signal) {
  const identity = await payloadDigest(JSON.stringify([request.aoi,request.contentProfile,selected.map(row => row.sha256)]));
  signal.throwIfAborted();
  const context = chunkScheduler.begin({aoiId:request.aoi,contentId:identity});
  const priorityTask = {context,chunks:tile.chunks};
  streamingPriority = priorityTask;
  const cancel = () => chunkScheduler.cancel(context);
  signal.addEventListener('abort',cancel,{once:true});
  let jobs;
  const geometries = [];
  try {
    const priorities = new Map(tile.chunks.map(chunk => [chunk.id,chunkPriority(chunk)]));
    const ordered = [...selected].sort((left,right) => priorities.get(right.id)-priorities.get(left.id));
    jobs = await Promise.all(ordered.map(descriptor => chunkScheduler.request({
      ...descriptor,...context,lod:descriptor.k,chunkId:descriptor.id,inBounds:true,
    },{priority:priorities.get(descriptor.id)})));
    signal.throwIfAborted();
    const completed = new Map(jobs.filter(row => row.status === 'ready').map(row => [row.chunkId,row.payload]));
    const unavailable = jobs.filter(row => row.status !== 'ready').map(row => ({
      id:row.chunkId,label:row.chunkId,reason:'Canonical region unavailable. Overview remains visible.',retryable:true,
    }));
    if (unavailable.length) return {unavailable};
    const mergedIds = prof.batches.flatMap(batch => batch.chunks);
    if (mergedIds.length !== selected.length || new Set(mergedIds).size !== selected.length ||
        mergedIds.some(id => !completed.has(id))) throw new Error('Render batches do not match the selected inventory');
    for (const batch of prof.batches) {
      const batchGeometry = mergeGeometries(batch.chunks.map(id => completed.get(id)));
      if (!batchGeometry) throw new Error('Canonical render batch could not be assembled');
      geometries.push(batchGeometry);
    }
    return {geometries,unavailable:[]};
  } catch (error) {
    geometries.forEach(geometry => geometry.dispose());
    throw error;
  } finally {
    if (streamingPriority === priorityTask) streamingPriority = null;
    signal.removeEventListener('abort',cancel);
    jobs?.forEach(row => row.payload?.dispose());
  }
}

async function loadSyntheticReplay(tile,root,cpu,signal) {
  if (!tile.layers?.track?.synthetic) return undefined;
  try {
    const bytes = await matchedBytes(root,tile.layers.track,{signal,track:false});
    const rows = new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
    const count = tile.layers.track.points;
    if (rows.byteLength !== count * 12) throw new Error('Synthetic track inventory mismatch');
    const events = [];
    const epoch = Date.UTC(2026,0,1);
    for (let sequence = 0; sequence < count; sequence += 1) {
      const offset = sequence * 12;
      const seconds = rows.getFloat32(offset,true);
      const x = rows.getFloat32(offset + 4,true);
      const z = rows.getFloat32(offset + 8,true);
      const y = viewer.hud.heightAt(cpu,tile,x,z);
      events.push({sourceId:'synthetic-track',sequence,timestamp:new Date(epoch + seconds * 1000).toISOString(),
        entityId:'course-marker',payload:{x,y,z,label:'Synthetic course'}});
    }
    const context = makeReplayContext(tile);
    const text = JSON.stringify({version:1,aoiId:tile.tile_id,crs:context.crs,verticalDatum:context.verticalDatum,
      units:'m',events});
    return parseReplay(text,context);
  } catch {return undefined;}
}

function updateWorkbenchReplay(frame,context) {
  if (viewer.activeSurfaceId !== context?.activeSurfaceId) return;
  currentReplay = context.coverage === 'settled' && frame?.selected ?
    {...frame.selected, displayPosition:frame.position, synthetic:frame.kind === 'synthetic'} : null;
  const syntheticRoute = Boolean(viewer.toggles.state && currentReplay?.synthetic);
  if (viewer.toggles.syntheticRoute !== syntheticRoute) setToggles({syntheticRoute});
  placeReplayMarker();
}

function placeReplayMarker() {
  const point = currentReplay?.displayPosition ?? currentReplay?.payload;
  replayMarker.visible = !!point && viewer.toggles.state;
  if (!point) return;
  const {extent_m,table} = viewer.tile;
  const elevation = currentReplay.synthetic ? viewer.hud.heightAt(viewer.cpu.height,viewer.tile,point.x,point.z) : point.y;
  replayMarker.position.set((point.x-extent_m/2)/table.scale,tableY(elevation)+0.012,(point.z-extent_m/2)/table.scale);
  replayMarker.material.color.set(currentReplay.freshness === 'stale' ? '#ffd17a' : '#82aee2');
}

// The capture harness deliberately requests a single real scene asset. Frame/entity
// submission records allow the harness to verify the one retained instance.
function setBenchmarkHero(id) {
  if (id !== null && !instances.some(item => item.mesh.name === id)) return false;
  benchmarkHero = id;
  if (viewer.tile) placeInstances();
  return true;
}

async function loadWorkbenchContext(request, {signal,publish}) {
  const {aoi,contentProfile} = request;
  if (viewer.tile?.tile_id !== aoi) mapContext.setContext(null,request.generation,signal);
  const root = `data/${aoi}/`;
  const transfers = observeTerrainTransfers(new URL(root,projectBase),signal);
  const options = {signal,track:false};
  const [tile,sceneDoc] = await Promise.all([fetchJson(root + 'tile.json',false,options),
    fetchJson(root + (fieldScenes ? 'field-scene.json' : 'scene.json'),false,options)]);
  if (fieldScenes) sceneDoc.fieldScene = true;
  const prof = tile.profiles?.[contentProfile];
  if (tile.tile_id !== aoi || sceneDoc.aoi !== aoi || !prof || !tile.textures?.length) {
    throw new Error('The requested place or content budget has no matching scene');
  }

  let version = 0;
  let coarse;
  if (tile.terrain_geometry && (viewer.tile?.tile_id !== aoi || viewer.coverage !== 'settled')) {
    const startup = await fetchJson(root + 'startup.json',false,options);
    if (startup?.schema !== 1 || startup.aoi !== aoi || startup.geometry_version !== tile.terrain_geometry.version ||
        startup.source_grid?.sha256 !== tile.terrain_geometry.grid_sha256 || startup.state !== 'coarse') {
      throw new Error('Startup package does not match this terrain');
    }
    const chunks = startup.batches.flatMap(row => row.chunks);
    const record = await surfaceIdentity(request,'refining',chunks,startup.textures);
    const activeSurfaceId = record.active_surface_id;
    const overview = {...prof,selection:Object.fromEntries(chunks.map(row => [row.id,row.k]))};
    const stage = await stageScene({tile,sceneDoc,prof:overview,aoi,batches:startup.batches,textures:startup.textures,
      includeEntities:false},signal);
    attachWorkbenchScene(tile,sceneDoc,contentProfile,overview,stage,'refining',request.generation,signal);
    viewer.activeSurfaceId = activeSurfaceId;
    viewer.committedSurface = record;
    coarse = {activeSurfaceId,items:[],assetsBytes:startup.assets_bytes,nominalPixels:startup.projected_nominal_px?.[contentProfile]};
    const overviewReceipt = () => describeContext(tile,aoi,activeSurfaceId,'refining',{
      generation:request.generation,transfers,encoded:coarse.assetsBytes,selectionError:coarse.nominalPixels,residentBytes:coarse.residentBytes,
    });
    publish({version:++version,activeSurfaceId,coverage:'refining',items:[],...overviewReceipt()});
    await afterSurfaceFrame(activeSurfaceId,signal);
    signal.throwIfAborted();
    coarse.residentBytes = contentTextureEstimate();
    publish({version:++version,activeSurfaceId,coverage:'refining',...overviewReceipt()});
  }

  async function refine() {
    if (signal.aborted) return;
    let stage;
    let chunks;
    let encoded;
    let adopted = false;
    try {
      if (tile.terrain_geometry) {
        const selected = tile.chunks.map(chunk => ({...chunk.lods.find(level => level.k === prof.selection[chunk.id]),id:chunk.id}));
        const record = await surfaceIdentity(request,'settled',selected,tile.textures);
        const [content,geometry] = await Promise.allSettled([
          stageScene({tile,sceneDoc,prof,aoi,batches:[],textures:tile.textures,includeEntities:true},signal),
          stageChunks(request,tile,prof,selected,signal),
        ]);
        if (content.status === 'fulfilled') stage = content.value;
        if (geometry.status === 'fulfilled') chunks = geometry.value;
        signal.throwIfAborted();
        if (content.status === 'rejected') throw content.reason;
        if (geometry.status === 'rejected') throw geometry.reason;
        if (chunks.unavailable.length) {
          const error = new Error('Canonical terrain download incomplete');
          error.unavailable = chunks.unavailable;
          throw error;
        }
        stage.geometries = chunks.geometries;
        stage.encodedBytes += selected.reduce((size,item) => size + item.bytes,0);
        encoded = selected.reduce((size,item) => size + item.bytes,0) + tile.textures.reduce((size,item) => size+item.bytes,0);
        attachWorkbenchScene(tile,sceneDoc,contentProfile,prof,stage,'settled',request.generation,signal);
        viewer.activeSurfaceId = record.active_surface_id;
        viewer.committedSurface = record;
      } else {
        const batches = prof.batches;
        const activeSurfaceId = await payloadDigest(JSON.stringify([aoi,contentProfile,request.generation,
          batches.map(row => row.sha256),tile.textures.map(row => row.sha256)]));
        stage = await stageScene({tile,sceneDoc,prof,aoi,batches,textures:tile.textures,includeEntities:true},signal);
        attachWorkbenchScene(tile,sceneDoc,contentProfile,prof,stage,'settled',request.generation,signal);
        viewer.activeSurfaceId = activeSurfaceId;
        viewer.committedSurface = null;
      }
      adopted = true;
      retryRefinement = null;
      const activeSurfaceId = viewer.activeSurfaceId;
      await afterSurfaceFrame(activeSurfaceId,signal);
      if (signal.aborted || viewer.activeSurfaceId !== activeSurfaceId) return;
      const snapshot = {activeSurfaceId,coverage:'settled',items:sceneItems(tile),
        ...describeContext(tile,aoi,activeSurfaceId,'settled',{
          generation:request.generation,transfers,encoded:encoded ?? prof.web_payload_bytes,selectionError:prof.error_px_nominal,
          residentBytes:contentTextureEstimate(),
        })};
      publish({version:++version,...snapshot});
      const syntheticReplay = await loadSyntheticReplay(tile,root,stage.cpu.height,signal);
      if (syntheticReplay && !signal.aborted && viewer.activeSurfaceId === snapshot.activeSurfaceId) {
        publish({version:++version,...snapshot,items:undefined,syntheticReplay});
      }
    } catch (error) {
      if (adopted) throw error;
      if (chunks?.geometries && stage?.geometries !== chunks.geometries) chunks.geometries.forEach(geometry => geometry.dispose());
      disposeStagedScene(stage);
      if (signal.aborted) return;
      if (!coarse) throw error;
      const unavailable = error.unavailable ?? [{id:'canonical',label:'canonical terrain',retryable:true,
        reason:'Fine terrain could not be loaded. Overview remains visible.'}];
      const {activeSurfaceId,assetsBytes,nominalPixels,residentBytes} = coarse;
      const snapshot = describeContext(tile,aoi,activeSurfaceId,'refining',{
        generation:request.generation,transfers,encoded:assetsBytes,selectionError:nominalPixels,residentBytes,
      });
      snapshot.streaming.unavailable = unavailable;
      retryRefinement = {activeSurfaceId,ids:new Set(unavailable.map(row => row.id)),run:refine,busy:false};
      publish({version:++version,activeSurfaceId,coverage:'refining',...snapshot});
    }
  }
  await refine();
}

function retryWorkbenchChunk(id,context) {
  const retry = retryRefinement;
  if (!retry || retry.busy || retry.activeSurfaceId !== context?.activeSurfaceId || !retry.ids.has(id)) return;
  retry.busy = true;
  return retry.run().finally(() => {retry.busy = false;});
}

const pickSceneSphere = createSceneItemSpherePicker();
function pickSceneItem(point) {
  return pickSceneSphere({...point,viewer,instances,terrainGroup});
}

const selectionPoint = new THREE.Vector3();
const selectionLocal = new THREE.Vector3();
const selectionInstance = new THREE.Matrix4();
const selectionClip = new THREE.Vector3();
const selectionCentre = new THREE.Vector3();
const selectionEye = new THREE.Vector3();
const selectionRay = new THREE.Raycaster();
const checkedSelection = {surface:null,item:null,eye:new THREE.Vector3(),point:new THREE.Vector3(),
  time:-Infinity,occluded:false};
let selectedEntity;
let mapOrbitTarget;
let selectionOrbitTransition;

function projectWorkbenchSelection(item,rendered,timestamp) {
  if (rendered?.activeSurfaceId !== viewer.activeSurfaceId || item !== viewer.selectedItem ||
      !selectedEntity?.mesh.visible || selectedEntity.index >= selectedEntity.mesh.count || viewer.debug !== 'none') return null;
  const {camera} = viewer;
  const {mesh,index} = selectedEntity;
  mesh.getMatrixAt(index,selectionInstance);
  selectionPoint.copy(selectionLocal).applyMatrix4(selectionInstance).applyMatrix4(mesh.matrixWorld);
  selectionClip.copy(selectionPoint).project(camera);
  if (Math.abs(selectionClip.x) > 1 || Math.abs(selectionClip.y) > 1 || Math.abs(selectionClip.z) > 1) {
    return {status:'offscreen'};
  }
  selectionEye.setFromMatrixPosition(camera.matrixWorld);
  const changedContext = checkedSelection.surface !== viewer.activeSurfaceId || checkedSelection.item !== item;
  const moved = !checkedSelection.eye.equals(selectionEye) || !checkedSelection.point.equals(selectionPoint);
  if (changedContext || moved && timestamp - checkedSelection.time >= 100) {
    const delta = selectionRay.ray.direction.copy(selectionPoint).sub(selectionEye);
    selectionRay.far = Math.max(0,delta.length() - 0.004);
    selectionRay.set(selectionEye,delta.normalize());
    checkedSelection.occluded = selectionRay.intersectObjects(terrainGroup.children,false).length > 0;
    checkedSelection.surface = viewer.activeSurfaceId;
    checkedSelection.item = item;
    checkedSelection.eye.copy(selectionEye);
    checkedSelection.point.copy(selectionPoint);
    checkedSelection.time = timestamp;
  }
  if (checkedSelection.occluded) return {status:'occluded'};
  const {min,max} = viewer.tile.height;
  tableSpace.localToWorld(selectionCentre.set(0,tableY((min+max)/2),0)).project(camera);
  return {status:'in-view',x:(selectionClip.x + 1) / 2,y:(1 - selectionClip.y) / 2,
    preferEast:selectionClip.x >= selectionCentre.x,preferBelow:selectionClip.y <= selectionCentre.y};
}

function releaseSelectionForPan() {
  selectionOrbitTransition = null;
  mapOrbitTarget = null;
  if (viewer.workbench?.getState().selectedItem) {
    viewer.workbench.releaseSelectionForPan();
  }
}

function updateWorkbenchScene({baseMap,overlays,radarSpeed = 1,selectedItem,renderedContext}) {
  viewer.radarSpeed = radarSpeed;
  if (!viewer.tile || viewer.activeSurfaceId !== renderedContext?.activeSurfaceId) return;
  viewer.selectedItem = selectedItem;
  const selected = selectedItem?.origin === 'public' &&
    instances.find(item => item.selectionId === selectedItem.id || item.entry.entity === selectedItem.id);
  if (selected !== selectedEntity) {
    const {controls} = viewer;
    if (selected) {
      if (!mapOrbitTarget) {
        mapOrbitTarget = controls.target.clone();
      }
      const {min,max} = selected.meta.bbox_m;
      selected.mesh.updateWorldMatrix(true,false);
      selected.mesh.getMatrixAt(selected.index,selectionInstance);
      const target = new THREE.Vector3((min[0]+max[0])/2,(min[1]+max[1])/2,(min[2]+max[2])/2)
        .applyMatrix4(selectionInstance).applyMatrix4(selected.mesh.matrixWorld);
      selectionOrbitTransition = null;
      if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) controls.target.copy(target);
      else selectionOrbitTransition = {from:controls.target.clone(),to:target,start:performance.now()};
    } else if (mapOrbitTarget) {
      selectionOrbitTransition = null;
      if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
        controls.target.copy(mapOrbitTarget);
        mapOrbitTarget = null;
      } else selectionOrbitTransition = {from:controls.target.clone(),to:mapOrbitTarget.clone(),
        start:performance.now(),returning:true};
    }
    controls.update();
  }
  selectedEntity = selected;
  featureMarker.visible = !!selected && overlays.entities;
  if (selected) {
    const {min,max} = selected.meta.bbox_m;
    selectionLocal.set((min[0]+max[0])/2,min[1]+(max[1]-min[1])*0.75,(min[2]+max[2])/2);
    positionFeatureMarker(selected);
  }
  setToggles({contours:overlays.contours,grid:overlays.grid,entities:overlays.entities,scatter:overlays.scatter,
    layers:overlays.streams,syntheticRoute:Boolean(overlays.state && currentReplay?.synthetic),slope:baseMap === 'slope',
    classes:baseMap === 'surface',imagery:baseMap === 'imagery',travel:Boolean(overlays.travel),state:overlays.state,radar:overlays.radar});
  placeReplayMarker();
}

function positionFeatureMarker({mesh, index}) {
  mesh.getMatrixAt(index, entityMatrix);
  featureMarker.position.setFromMatrixPosition(entityMatrix);
  featureMarker.position.y += 0.002;
}

function applyDisplayTreatment(display) {
  const previous = viewer.display;
  viewer.display = display;
  if (display.backdrop !== previous?.backdrop) {
    const texture = display.backdrop ? createBackdropTexture(display.backdrop) : null;
    const uniforms = compositeMat.uniforms;
    uniforms.u_bg.value?.dispose();
    uniforms.u_bg.value = texture;
    uniforms.u_hasBg.value = texture ? 1 : 0;
    if (texture) uniforms.u_bgSize.value.set(texture.image.width, texture.image.height);
  }
  setLook(display.treatment.blend === 'additive' ? 'additive' : 'opaque');
}

function renderImmersive(renderer, camera, frame, timestampMs, cpuStart) {
  renderer.info.reset();
  renderer.xr.updateCamera(camera);
  const xrCamera = renderer.xr.getCamera();
  tableSpace.updateMatrixWorld(true);
  viewer.immersive.frame(frame,xrCamera);
  const resourceCapture = viewer.resourceCapture;
  resourceCapture?.beginFrame(rendererResources());
  renderer.clear(true,true,false);
  renderer.render(scene,camera);
  viewer.sceneInfo = {triangles:renderer.info.render.triangles,calls:renderer.info.render.calls};
  finishResourceFrame(resourceCapture);
  renderer.getContext().flush();
  announceFrame(timestampMs,cpuStart,'xr');
  viewer.onFrame?.();
}

async function attachWorkbenchXr(args) {
  const {session,referenceSpace,referenceSpaceType,signal,onCleanup} = args;
  const {renderer,controls,camera} = viewer;
  if (viewer.coverage !== 'settled' || renderer.xr.isPresenting) throw new Error('A settled scene is required for immersive placement');
  const original = {target:controls.target.clone(), controls:controls.enabled, position:camera.position.clone(),
    facing:camera.quaternion.clone(),up:camera.up.clone(),view:camera.view ? {...camera.view} : null,
    near:camera.near,far:camera.far, colorSpace:renderer.outputColorSpace};
  const presentation = createXrPresentation({...args,scene,
    placeTable({viewerPosition,orientation,basis}) {
      const offset = new THREE.Vector3(-0.25,-0.62,-1.30).applyQuaternion(orientation);
      tableSpace.position.copy(viewerPosition).add(offset);
      if (basis === 'local-floor') tableSpace.position.y = Math.max(0.30,tableSpace.position.y);
      tableSpace.quaternion.copy(orientation);
      tableSpace.updateMatrixWorld(true);
    },
    getMarkers(state) {
      if (!state.overlays.entities) return [];
      const selectedId = state.selectedItem?.origin === 'public' ? state.selectedItem.id : null;
      const selected = instances.find(item => item.selectionId === selectedId || item.entry.entity === selectedId);
      const position = new THREE.Vector3();
      const marked = instances.map(item => {
        const {entry,meta,selectionId,mesh,index} = item;
        mesh.getMatrixAt(index, entityMatrix);
        position.setFromMatrixPosition(entityMatrix);
        return {id:selectionId,label:assetDisplayName(entry.entity,meta.title ?? meta.name),
          selected:item === selected,anchor:tableSpace.localToWorld(position).toArray()};
      });
      return marked.sort((left,right) => Number(right.selected)-Number(left.selected)).slice(0,12);
    },
    occluded(_anchor,position,cameras) {
      const ray = new THREE.Raycaster();
      return cameras.some(eye => {
        const origin = eye.getWorldPosition(new THREE.Vector3());
        const delta = position.clone().sub(origin);
        ray.far = Math.max(0,delta.length()-0.007);
        ray.set(origin,delta.normalize());
        return ray.intersectObjects(terrainGroup.children,false).length > 0;
      });
    },
  });
  onCleanup(() => {
    presentation.dispose();
    viewer.immersive = null;
    renderer.xr.enabled = false;
    renderer.outputColorSpace = original.colorSpace;
    xrSrgb.value = 0;
    tableSpace.position.set(0,0,0);
    tableSpace.quaternion.identity();
    tableSpace.updateMatrixWorld(true);
    controls.target.copy(original.target);
    controls.enabled = original.controls;
    camera.position.copy(original.position);
    camera.quaternion.copy(original.facing);
    camera.up.copy(original.up);
    camera.view = original.view;
    camera.near = original.near;
    camera.far = original.far;
    camera.updateProjectionMatrix();
    camera.updateMatrixWorld();
  });
  controls.enabled = false;
  camera.near = 0.05;
  camera.far = 20;
  camera.updateProjectionMatrix();
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  xrSrgb.value = 1;
  renderer.xr.enabled = true;
  renderer.xr.setReferenceSpaceType(referenceSpaceType);
  await renderer.xr.setSession(session);
  signal.throwIfAborted();
  renderer.xr.setReferenceSpace(referenceSpace);
  viewer.immersive = presentation;
  return {recenter:presentation.recenter,referenceReset:presentation.referenceReset};
}

// ---------- boot (13.2) ----------

function chooseProfile(profiles) {
  const asked = new URLSearchParams(location.search).get('profile');
  if (asked && profiles[asked]) return asked;
  const fine = window.matchMedia('(pointer: fine)').matches && window.innerWidth >= 1024;
  const order = profilesBySize({ profiles });
  return fine ? order[0] : order[order.length - 1];
}

async function boot() {
  const canvas = document.getElementById('view') || document.body.appendChild(document.createElement('canvas'));
  canvas.id = 'view';
  if (legacyMode) canvas.style.cssText = 'position:fixed;inset:0;width:100%;height:100%;display:block';
  const gl = canvas.getContext('webgl2', { antialias: false, alpha: !legacyMode, depth: !legacyMode, stencil: false,
    powerPreference: 'high-performance' });
  if (!supportsFloatTarget(gl)) {
    if (legacyMode) await showFallback(canvas);
    else {
      startupMessage('Graphics unavailable. Loading recovery options…');
      const config = await fetchJson('config.json',true);
      canvas.remove();
      showWorkbenchRecovery({config,title:'Interactive terrain unavailable',note:FALLBACK_TEXT,back:() => location.reload()});
      viewer.fallback = true;
    }
    return;
  }
  const renderer = new THREE.WebGLRenderer({ canvas, context: gl });
  // Every shader here is raw and writes linear color; sRGB encoding is the composite pass alone (13.4).
  // A linear output space also keeps three.js from encoding the clear color.
  renderer.outputColorSpace = THREE.LinearSRGBColorSpace;
  renderer.autoClear = false;
  renderer.info.autoReset = false;
  viewer.renderer = renderer;
  viewer.camera = createCamera(window.innerWidth / Math.max(1, window.innerHeight));
  viewer.controls = createControls(viewer.camera, canvas);
  const introInput = new AbortController();
  if (!legacyMode) {
    const stopIntroRotation = () => introMotion.stop();
    for (const type of ['pointerdown','wheel','keydown']) {
      window.addEventListener(type,stopIntroRotation,{capture:true,passive:true,signal:introInput.signal});
    }
    canvas.addEventListener('webglcontextlost',stopIntroRotation,{signal:introInput.signal});
  }
  buildPasses();
  if (legacyMode) {
    document.getElementById('startup')?.setAttribute('hidden','');
    resize();
    window.addEventListener('resize', () => resize());
  }

  // The AOI comes from data only (17.14): `?aoi=`, else the `aoi` key of the site's config.json.
  const cfg = await fetchJson('config.json', true);
  if (!legacyMode) {
    fieldScenes = cfg?.field_scenes === true;
    autoIntro = cfg?.portfolio === true;
    startupMessage('Loading terrain workbench…');
    const [opaque, additive] = await Promise.all([fetchJson('look/opaque.json'), fetchJson('look/additive.json')]);
    Object.assign(viewer, {looks:{opaque, additive}, look:'opaque'});
    travelLabels = createTravelLabels(canvas,(x,z) => viewer.hud.heightAt(viewer.cpu.height,viewer.tile,x,z));
    renderer.setAnimationLoop(frame);
    const camera = createTerrainView({viewer, canvas, resetView, defaultView:DEFAULT_VIEW, releaseSelectionForPan});
    viewer.workbench = mountProductionWorkbench({
      canvas, config:cfg, profileInfo:PROFILE_INFO, loadContext:loadWorkbenchContext,
      resize, fit:camera.fit, view:camera.view,readScale:camera.readScale,pick:pickSceneItem, updateScene:updateWorkbenchScene,
      assetScale:{options:ASSET_SCALE_OPTIONS,value:viewer.assetScale,change:setAssetScale},
      replayIntro,autoIntro,
      terrainScale:{read:() => viewer.tile ? {values:[0,...viewer.tile.table.exaggeration_allowed],value:viewer.exaggeration} : null,
        change:setExaggeration},
      cancelFit:camera.cancelFit, dispose:camera.dispose,
      projectSelection:projectWorkbenchSelection,retryChunk:retryWorkbenchChunk,
      setDisplay:applyDisplayTreatment,updateReplay:updateWorkbenchReplay,attachXr:attachWorkbenchXr,
      getMapContext:mapContext.snapshot,observeMapContext,
      loadAnalysis:loadWorkbenchAnalysis,getStation:workbenchStation,observeEvidence:observeSceneEvidence,runBenchmark:options=>captureVisitorBenchmark(viewer,options),
    });
    document.getElementById('startup')?.setAttribute('hidden','');
    const detachRecovery = attachGraphicsRecovery(canvas,cfg);
    function releasePage(event) {
      if (event.persisted) return;
      window.removeEventListener('pagehide',releasePage);
      detachRecovery();
      introInput.abort();
      renderer.setAnimationLoop(null);
      viewer.workbench.destroy();
      mapContext.setContext(null);
      layers.setTile(null);
      viewer.controls.dispose();
      chunkScheduler.close();
      travelLabels?.hide();
      releasePhoto?.();
      dissolveMaterial.dispose();
      renderer.dispose();
      renderer.forceContextLoss();
    }
    window.addEventListener('pagehide',releasePage);
    await viewer.workbench.ready;
    return;
  }
  const aoi = params.get('aoi') || cfg?.aoi;
  if (!aoi) throw new Error('no AOI: add ?aoi=<id> to the URL or "aoi" to config.json');
  if (!/^[a-z0-9_]+$/.test(aoi)) throw new Error(`bad aoi ${aoi}`);
  const [tile, sceneDoc, validation, opaque, additive] = await Promise.all([
    fetchJson(`data/${aoi}/tile.json`),
    fetchJson(`data/${aoi}/scene.json`),
    fetchJson(`data/${aoi}/validation.json`, true),
    fetchJson('look/opaque.json'),
    fetchJson('look/additive.json'),
  ]);
  Object.assign(viewer, { tile, scene: sceneDoc, validation, looks: { opaque, additive } });
  scatter.setTile(tile);
  layers.setTile(tile);
  viewer.exaggeration = tile.table.exaggeration_default;

  const name = chooseProfile(tile.profiles);
  bytesExpected = tile.profiles[name].web_payload_bytes;
  const tex = {};
  await Promise.all(tile.textures.map(async (desc) => {
    const bytes = await fetchBytes(`data/${aoi}/${desc.file}`);
    tex[desc.id] = makeDataTexture(desc, bytes);
    viewer.cpu[desc.id] = { data: bytes.subarray(0, desc.width * desc.height * BYTES_PER_TEXEL[desc.format]),
      width: desc.width, height: desc.height };
  }));
  viewer.textureBytesLoaded = bytesLoaded;
  U.u_height.value = tex.height;
  U.u_nao.value = tex.nao;
  U.u_hMin.value = tile.height.min;
  U.u_hMax.value = tile.height.max;
  U.u_extent.value = tile.extent_m;
  U.u_gridOffset.value.set(tile.origin.E0 % 1000, tile.origin.N_top % 1000);
  if (cfg?.room) loadRoom(); // `tilepipe site` sets `room` only when it shipped assets/room.jpg, so no 404

  viewer.look = viewer.looks[PROFILE_LOOK[name]] ? PROFILE_LOOK[name] : 'opaque'; // 13.2 step 2
  renderer.setAnimationLoop(frame);
  const rise = riseEnabled();
  if (rise) viewer.rise = 0; // set before the first terrain frame; findGroundHeights still sees full height
  await setProfile(name);
  if (rise) startRise();
}

Object.assign(viewer, { setProfile, setLook, setExaggeration, setToggles, setDebug, setGroundDisc, measureOverdraw,
  terrainUniforms: U, observeFrames, rendererResources, setBenchmarkHero, scatter, scatterReady: Promise.resolve(false),
  layers, layersReady: Promise.resolve(false),
  resetCamera: () => resetView(viewer.camera, viewer.controls) });
window.tilepipe = viewer;
viewer.ready = boot().catch(async (e) => {
  if (!legacyMode) {
    const config = await fetchJson('config.json',true);
    document.getElementById('view')?.remove();
    showWorkbenchRecovery({config,title:'Terrain workbench unavailable',
      note:'The workbench could not load. Try again or open the technical evidence.',back:() => location.reload()});
    viewer.fallback = true;
    return;
  }
  console.error(e);
  const p = document.body.appendChild(document.createElement('p'));
  p.id = 'load-error';
  p.style.cssText = 'position:fixed;top:40%;width:100%;text-align:center;color:#FF6B6B;font:15px system-ui,sans-serif';
  p.textContent = `Load failed: ${e.message}`;
  throw e;
});
