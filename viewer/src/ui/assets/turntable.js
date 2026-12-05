import {ACESFilmicToneMapping, ArrowHelper, Box3, CanvasTexture, Color, DirectionalLight, Group, GridHelper, Mesh, MeshBasicMaterial,
  NoColorSpace, PMREMGenerator, PerspectiveCamera, PlaneGeometry, Scene, ShaderMaterial, Vector3, WebGLRenderer} from 'three';
import {RoomEnvironment} from 'three/addons/environments/RoomEnvironment.js';
import {HDRLoader} from 'three/addons/loaders/HDRLoader.js';
import {GLTFLoader} from 'three/addons/loaders/GLTFLoader.js';
import {disposeEntityMaterial, loadPbrEntity} from '../../entity_materials.js';

const channels = {
  base_color: ['map', 0], normal: ['normalMap', 0], roughness: ['roughnessMap', 2],
  metallic: ['metalnessMap', 3], occlusion: ['aoMap', 1],
};
const lightingPresets = {
  rendered: {intensity: .95, exposure: 1.15, key: 2.1, rim: 1.15, rotation: .25},
  softbox: {file: 'softbox.hdr', intensity: 1.35, exposure: 1.15, key: .35, rim: .12, rotation: .55},
  daylight: {file: 'daylight.hdr', intensity: 1.1, exposure: 1.1, key: .4, rim: .16, rotation: 1.1},
};
const orbitStart = Object.freeze({azimuth: .68, elevation: .32});

function diagnosticMaterial(texture, channel, kind) {
  if (kind === 'base_color') return new MeshBasicMaterial({map: texture, toneMapped: false});
  return new ShaderMaterial({
    uniforms: {channelMap: {value: texture}, channel: {value: channel}},
    vertexShader: `varying vec2 sampleUv;
      void main() {
        sampleUv = uv;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }`,
    fragmentShader: `uniform sampler2D channelMap;
      uniform int channel;
      varying vec2 sampleUv;
      void main() {
        vec3 raw = texture2D(channelMap, sampleUv).rgb;
        vec3 value = channel == 0 ? raw : vec3(channel == 1 ? raw.r : channel == 2 ? raw.g : raw.b);
        gl_FragColor = vec4(value, 1.0);
        #include <colorspace_fragment>
      }`,
  });
}

function contactShadow(size) {
  const image = document.createElement('canvas');
  image.width = image.height = 64;
  const context = image.getContext('2d');
  const fade = context.createRadialGradient(32, 32, 2, 32, 32, 32);
  fade.addColorStop(0, '#26352d60');
  fade.addColorStop(.6, '#26352d35');
  fade.addColorStop(1, '#26352d00');
  context.fillStyle = fade;
  context.fillRect(0, 0, 64, 64);
  const texture = new CanvasTexture(image);
  texture.colorSpace = NoColorSpace;
  const shadow = new Mesh(new PlaneGeometry(size.x * 1.55, size.z * 1.55),
    new MeshBasicMaterial({map: texture, transparent: true, depthWrite: false, toneMapped: false}));
  shadow.rotation.x = -Math.PI / 2;
  return shadow;
}

/** Render all LOD and channel choices at one descriptor-bound pose and light rig. */
export function createTurntable(canvas, descriptor) {
  const bounds = new Box3(new Vector3(...descriptor.bbox_m.min), new Vector3(...descriptor.bbox_m.max));
  const size = bounds.getSize(new Vector3());
  const target = bounds.getCenter(new Vector3());
  const radius = size.length() * .5;
  if (!Number.isFinite(radius) || radius <= 0 || [size.x, size.y, size.z].some(n => n <= 0)) {
    throw new Error('Asset bounds are unavailable');
  }
  const renderer = new WebGLRenderer({canvas, antialias: true, alpha: false});
  const loader = new GLTFLoader();
  const camera = new PerspectiveCamera(37, 1, radius / 30, radius * 80);
  const scene = new Scene();
  renderer.toneMapping = ACESFilmicToneMapping;
  const lights = new Group();
  const key = new DirectionalLight(0xfff4e6);
  key.position.set(1.6, 2.4, 1.4);
  const rim = new DirectionalLight(0xc7e1ff);
  rim.position.set(-1.4, 1.1, -.8);
  lights.add(key, rim);
  scene.add(lights);
  const pmrem = new PMREMGenerator(renderer);
  function createNeutralEnvironment() {
    const room = new RoomEnvironment();
    try {
      return pmrem.fromScene(room, .04);
    } finally {
      room.dispose();
    }
  }
  let neutral = createNeutralEnvironment();
  const environments = new Map();
  let lightingRequest = 0;
  let hdriActive = false;
  let lightAngle = 0;

  function applyLighting(name, target) {
    const preset = lightingPresets[name];
    scene.environment = target.texture;
    scene.environmentIntensity = preset.intensity;
    hdriActive = Boolean(preset.file);
    scene.environmentRotation.y = preset.rotation + (hdriActive ? lightAngle : 0);
    renderer.toneMappingExposure = preset.exposure;
    key.intensity = preset.key;
    rim.intensity = preset.rim;
    canvas.dataset.lighting = name;
    draw();
  }

  async function setLighting(name, base) {
    const generation = ++lightingRequest;
    const preset = lightingPresets[name];
    if (!preset.file) {
      applyLighting(name, neutral);
      return true;
    }
    let pending = environments.get(name);
    if (!pending) {
      pending = new HDRLoader().loadAsync(new URL(preset.file, base).href).then(texture => {
        try {
          return closed ? null : pmrem.fromEquirectangular(texture);
        } finally {
          texture.dispose();
        }
      }).catch(error => {
        if (environments.get(name) === pending) environments.delete(name);
        throw error;
      });
      environments.set(name, pending);
    }
    const target = await pending;
    if (closed || !target || generation !== lightingRequest) return false;
    applyLighting(name, target);
    return true;
  }
  const spacing = radius >= .3 ? .25 : .025;
  const divisions = Math.ceil(radius * 4 / spacing);
  const grid = new GridHelper(divisions * spacing, divisions, 0x789594, 0xa4aaa4);
  grid.position.set(target.x, bounds.min.y - radius / 1000, target.z);
  grid.material.transparent = true;
  grid.material.opacity = .65;
  const shadow = contactShadow(size);
  shadow.position.set(target.x, bounds.min.y, target.z);
  const heading = new ArrowHelper(new Vector3(0, 0, 1), new Vector3(target.x, bounds.min.y + radius / 100,
    bounds.max.z + radius * .19), radius * .38, 0x216573, radius * .14, radius * .13);
  scene.add(grid, shadow, heading);

  let mesh;
  let original;
  let diagnostic;
  let closed = false;
  let loadGeneration = 0;
  let view = {...orbitStart};
  let channel = 'material';
  let spinning = false;
  let lightSpinning = false;
  let frameId = 0;
  let lastFrame;
  let drag;
  const listeners = new AbortController();
  const motion = window.matchMedia('(prefers-reduced-motion: reduce)');

  function draw() {
    if (closed || canvas.clientWidth === 0 || canvas.clientHeight === 0) return;
    renderer.render(scene, camera);
  }
  function pose() {
    const fov = camera.fov * Math.PI / 360;
    const halfAngle = Math.min(fov, Math.atan(Math.tan(fov) * camera.aspect));
    const distance = radius / Math.sin(halfAngle) * 1.12;
    const horizontal = distance * Math.cos(view.elevation);
    camera.position.set(target.x + horizontal * Math.sin(view.azimuth),
      target.y + distance * Math.sin(view.elevation), target.z + horizontal * Math.cos(view.azimuth));
    camera.lookAt(target);
    draw();
  }
  function resize() {
    if (closed || !canvas.clientWidth || !canvas.clientHeight) return;
    renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
    renderer.setSize(canvas.clientWidth, canvas.clientHeight, false);
    camera.aspect = canvas.clientWidth / canvas.clientHeight;
    camera.updateProjectionMatrix();
    pose();
  }
  function orient(deltaX = 0, deltaY = 0) {
    view.azimuth = (view.azimuth + deltaX) % (2 * Math.PI);
    view.elevation = Math.min(1.40, Math.max(0.04, view.elevation + deltaY));
    pose();
  }
  function tick(time) {
    if (lastFrame !== undefined) {
      const elapsed = time - lastFrame;
      if (lightSpinning && hdriActive) {
        const turn = 2 * Math.PI;
        const step = elapsed * turn / 60000;
        lightAngle = (lightAngle + step) % turn;
        scene.environmentRotation.y = (scene.environmentRotation.y + step) % turn;
      }
      if (spinning) orient(Math.min(100, elapsed) * .00045);
      else if (hdriActive) draw();
    }
    lastFrame = time;
    frameId = requestAnimationFrame(tick);
  }
  function updateAnimation() {
    if (!closed && (spinning || lightSpinning)) {
      if (!frameId) frameId = requestAnimationFrame(tick);
    } else {
      cancelAnimationFrame(frameId);
      frameId = 0;
      lastFrame = undefined;
    }
  }
  function setRotating(value) {
    spinning = value;
    updateAnimation();
    return spinning;
  }
  function setLightRotating(value) {
    lightSpinning = value;
    updateAnimation();
    return lightSpinning;
  }
  function setBackground(value) {
    const tabletop = value === 'tabletop';
    scene.background = new Color(tabletop ? 0x222c33 : 0xe6e9e3);
    grid.material.opacity = tabletop ? .50 : .65;
    draw();
  }
  function setChannel(value) {
    channel = value;
    if (!mesh) return;
    diagnostic?.dispose();
    diagnostic = null;
    const [mapName, index] = channels[channel] ?? [];
    const map = original[mapName];
    if (map) diagnostic = diagnosticMaterial(map, index, channel);
    mesh.material = diagnostic ?? original;
    draw();
  }
  function releaseMesh() {
    if (!mesh) return;
    scene.remove(mesh);
    diagnostic?.dispose();
    diagnostic = null;
    mesh.geometry.dispose();
    disposeEntityMaterial(original);
    mesh = null;
  }

  function releaseEnvironments() {
    for (const environment of environments.values()) {
      void environment.then(target => target?.dispose(), () => {});
    }
    environments.clear();
  }

  const {signal} = listeners;
  canvas.addEventListener('webglcontextrestored', () => {
    ++lightingRequest;
    releaseEnvironments();
    neutral.dispose();
    neutral = createNeutralEnvironment();
    applyLighting('rendered', neutral);
  }, {signal});
  canvas.addEventListener('pointerdown', event => {
    if (event.button !== 0) return;
    drag = {id: event.pointerId, x: event.clientX, y: event.clientY};
    canvas.setPointerCapture(event.pointerId);
  }, {signal});
  canvas.addEventListener('pointermove', event => {
    if (drag?.id !== event.pointerId) return;
    orient((event.clientX - drag.x) * .011, (drag.y - event.clientY) * .009);
    drag = {...drag, x: event.clientX, y: event.clientY};
  }, {signal});
  for (const event of ['pointerup', 'pointercancel', 'lostpointercapture']) {
    canvas.addEventListener(event, () => { drag = null; }, {signal});
  }
  canvas.addEventListener('keydown', event => {
    const directions = {ArrowLeft: [-.15, 0], ArrowRight: [.15, 0], ArrowUp: [0, .10], ArrowDown: [0, -.10]};
    if (!Object.hasOwn(directions, event.key)) return;
    event.preventDefault();
    orient(...directions[event.key]);
  }, {signal});
  const observer = new ResizeObserver(resize);
  observer.observe(canvas);
  applyLighting('rendered', neutral);
  setBackground('studio');
  resize();

  return Object.freeze({
    async load(bytes, lod, signal) {
      const generation = ++loadGeneration;
      const result = await loadPbrEntity(loader, bytes, descriptor, lod);
      if (closed || signal?.aborted || loadGeneration !== generation) {
        result.geometry.dispose();
        disposeEntityMaterial(result.material);
        return false;
      }
      releaseMesh();
      original = result.material;
      mesh = new Mesh(result.geometry, original);
      scene.add(mesh);
      setChannel(channel);
      return true;
    },
    setChannel, setBackground, setLighting, setRotating, setLightRotating, orient,
    reset() { setRotating(false); view = {...orbitStart}; pose(); },
    captureView() { return {camera: camera.position.toArray(), target: target.toArray(), projection: camera.projectionMatrix.toArray(),
      spinning, lightRotation: scene.environmentRotation.y, light: lights.children.map(node => ({intensity: node.intensity, position: node.position.toArray()}))}; },
    get spacing() { return spacing; },
    get reducedMotion() { return motion.matches; },
    dispose() {
      closed = true;
      setRotating(false);
      listeners.abort();
      observer.disconnect();
      releaseMesh();
      for (const node of [grid, heading.line, heading.cone, shadow]) { node.geometry.dispose(); node.material.dispose(); }
      shadow.material.map.dispose();
      neutral.dispose();
      releaseEnvironments();
      pmrem.dispose();
      renderer.dispose();
      renderer.forceContextLoss();
    },
  });
}
