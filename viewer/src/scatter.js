// Surface scatter, extension stage `scatter` (Deviation D-23). Two views, both off by default:
//   classes  the surface classes of biomes.toml drawn on the terrain batches, in place of the terrain shading
//   scatter  one InstancedMesh per scatter mesh, each one draw, at the profile's instance count from tile.json
// Nothing is fetched until a view is first turned on, so the default scene, its payload, and the bench counts are
// those of SPEC 13. All requests are same-origin, under data/<aoi>/.
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import terrainVert from './shaders/terrain.vert.glsl';
import classFrag from './shaders/scatter_class.frag.glsl';

const MAX_CLASSES = 8; // u_classColor in scatter_class.frag.glsl
const FLOATS = 5; // per instance: x, y, z (TL m), heading_deg, scale

async function getBuffer(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res.arrayBuffer();
}

// deps: { U, rawMaterial, entityMaterial, srgbHexToLinear } from main.js
export function createScatter(deps) {
  const group = new THREE.Group();
  group.name = 'scatter';
  group.visible = false;
  const state = { tile: null, prof: null, loading: null, classMat: null, meshes: [] }; // meshes: { mesh, rows, info }

  async function load() {
    const { tile } = state;
    const s = tile.scatter;
    const base = `data/${tile.tile_id}/`;
    const [mask, ...parts] = await Promise.all([
      getBuffer(base + s.mask.file),
      ...s.meshes.flatMap((m) => [getBuffer(base + m.file), getBuffer(base + m.instances_file)]),
    ]);
    const tex = new THREE.DataTexture(new Uint8Array(mask), s.mask.width, s.mask.height, THREE.RedFormat,
      THREE.UnsignedByteType);
    Object.assign(tex, { colorSpace: THREE.NoColorSpace, generateMipmaps: false, flipY: false, unpackAlignment: 1,
      minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter, needsUpdate: true });
    const colors = Array.from({ length: MAX_CLASSES }, (_, i) => new THREE.Vector3(
      ...deps.srgbHexToLinear(s.classes[Math.min(i, s.classes.length - 1)].color_srgb)));
    state.classMat = deps.rawMaterial(terrainVert, classFrag, {
      u_viewProj: deps.U.u_viewProj, u_tableFromTL: deps.U.u_tableFromTL, u_nao: deps.U.u_nao,
      u_extent: deps.U.u_extent, u_lightDir: deps.U.u_lightDir, u_class: { value: tex },
      u_classColor: { value: colors },
    }, { polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1 });
    const loader = new GLTFLoader();
    for (const [i, info] of s.meshes.entries()) {
      const res = await loader.parseAsync(parts[2 * i], '');
      let geom = null;
      res.scene.traverse((o) => { if (o.isMesh && !geom) geom = o.geometry; });
      geom = geom.toNonIndexed(); // flat facets
      geom.computeVertexNormals();
      const rows = new Float32Array(parts[2 * i + 1]);
      if (rows.length !== FLOATS * info.instances) throw new Error(`${info.instances_file}: ${rows.length} floats`);
      const mesh = new THREE.InstancedMesh(geom, deps.entityMaterial(info.color_srgb), Math.max(1, info.instances));
      mesh.name = `scatter_${info.id}`;
      mesh.frustumCulled = false;
      group.add(mesh);
      state.meshes.push({ mesh, rows, info });
    }
    setCounts();
  }

  function setCounts() {
    const counts = (state.prof && state.prof.scatter && state.prof.scatter.instances) || {};
    for (const it of state.meshes) it.mesh.count = Math.min(counts[it.info.id] || 0, it.info.instances);
  }

  return {
    group,
    get loaded() { return state.meshes.length > 0; },
    setTile(tile) { state.tile = tile; },
    // Resolves when both views can draw. Returns false when the tile has no scatter block.
    ensure() {
      if (!state.tile || !state.tile.scatter) return Promise.resolve(false);
      if (!state.loading) state.loading = load().then(() => true);
      return state.loading;
    },
    // Instance counts of one profile (tile.json profiles.<name>.scatter); the instance list is a shared prefix.
    setProfile(prof) {
      state.prof = prof;
      setCounts();
    },
    // Table-space matrices: TL position through tableY, yaw from heading, scale table_size_m times the jitter.
    place(tableY, S, half) {
      const m = new THREE.Matrix4();
      const q = new THREE.Quaternion();
      const up = new THREE.Vector3(0, 1, 0);
      const p = new THREE.Vector3();
      const k = new THREE.Vector3();
      for (const { mesh, rows, info } of state.meshes) {
        for (let i = 0; i < info.instances; i++) {
          const r = rows.subarray(FLOATS * i, FLOATS * i + FLOATS);
          q.setFromAxisAngle(up, Math.PI - THREE.MathUtils.degToRad(r[3]));
          p.set((r[0] - half) / S, tableY(r[1]), (r[2] - half) / S);
          const s = info.table_size_m * r[4];
          m.compose(p, q, k.set(s, s, s));
          mesh.setMatrixAt(i, m);
        }
        mesh.instanceMatrix.needsUpdate = true;
      }
    },
    // Show the scatter group, and swap the terrain batches to the class material while the classes view is on.
    apply(toggles, terrainGroup, terrainMat) {
      group.visible = Boolean(toggles.scatter) && this.loaded;
      const mat = toggles.classes && state.classMat ? state.classMat : terrainMat;
      for (const o of terrainGroup.children) o.material = mat;
    },
    // What the scatter adds to the frame for one profile, for the HUD budget panel.
    counts(prof) {
      const s = prof.scatter;
      if (!s) return null;
      const n = Object.values(s.instances).reduce((a, b) => a + b, 0);
      return { instances: n, tris: s.tris, draws: s.draws };
    },
  };
}
