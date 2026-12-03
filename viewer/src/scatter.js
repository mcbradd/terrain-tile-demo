// Surface scatter, extension stage `scatter` (Deviation D-23). Two views, both off by default:
//   classes  the surface classes of biomes.toml drawn on the terrain batches, in place of the terrain shading
//   scatter  one InstancedMesh per scatter mesh, each one draw, at the profile's instance count from tile.json
// Nothing is fetched until a view is first turned on, so the default scene, its payload, and the bench counts are
// those of SPEC 13. All requests are same-origin, under data/<aoi>/.
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import terrainVert from './shaders/terrain.vert.glsl';
import terrainFrag from './shaders/terrain.frag.glsl';
import {composeSurfaceFrag} from './surface_shader.js';
export const surfaceFrag = composeSurfaceFrag(terrainFrag);

const MAX_CLASSES = 8; // u_classColor in scatter_class.frag.glsl
const FLOATS = 5; // per instance: x, y, z (TL m), heading_deg, scale

async function getBuffer(url, signal) {
  const res = await fetch(url, { signal });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res.arrayBuffer();
}

// deps: { U, rawMaterial, entityMaterial, srgbHexToLinear } from main.js
export function createScatter(deps) {
  const group = new THREE.Group();
  group.name = 'scatter';
  group.visible = false;
  const state = { tile:null, prof:null, loading:null, classMat:null, meshes:[], controller:new AbortController() };

  function disposeResource(classMat, meshes) {
    classMat?.uniforms.u_class.value.dispose();
    classMat?.dispose();
    for (const {mesh} of meshes) {
      mesh.removeFromParent();
      mesh.geometry.dispose();
      mesh.material.dispose();
      mesh.dispose();
    }
  }

  async function load(tile, signal) {
    const s = tile.scatter;
    const base = `data/${tile.tile_id}/`;
    const [mask, ...parts] = await Promise.all([
      getBuffer(base + s.mask.file, signal),
      ...s.meshes.flatMap(m => [getBuffer(base + m.file, signal), getBuffer(base + m.instances_file, signal)]),
    ]);
    signal.throwIfAborted();
    const tex = new THREE.DataTexture(new Uint8Array(mask), s.mask.width, s.mask.height, THREE.RedFormat,
      THREE.UnsignedByteType);
    Object.assign(tex, { colorSpace:THREE.NoColorSpace, generateMipmaps:false, flipY:false, unpackAlignment:1,
      minFilter:THREE.NearestFilter, magFilter:THREE.NearestFilter, needsUpdate:true });
    const colors = Array.from({length:MAX_CLASSES}, (_, i) => new THREE.Vector3(
      ...deps.srgbHexToLinear(s.classes[Math.min(i, s.classes.length - 1)].color_srgb)));
    const classMat = deps.rawMaterial(terrainVert,surfaceFrag,{
      ...deps.U,u_class:{value:tex},
      u_classColor:{value:colors},
    }, {polygonOffset:true, polygonOffsetFactor:1, polygonOffsetUnits:1,xrOutput:true});
    const meshes = [];
    const loader = new GLTFLoader();
    try {
      for (const [i, info] of s.meshes.entries()) {
        const rows = new Float32Array(parts[2*i + 1]);
        if (rows.length !== FLOATS * info.instances) throw new Error(`${info.instances_file}: ${rows.length} floats`);
        const res = await loader.parseAsync(parts[2*i], '');
        let geometry = null;
        res.scene.traverse(object => {
          if (!object.isMesh) return;
          if (!geometry) geometry = object.geometry.index ? object.geometry.toNonIndexed() : object.geometry.clone();
          object.geometry.dispose();
          for (const material of [].concat(object.material)) material.dispose();
        });
        if (!geometry) throw new Error('Scatter mesh has no geometry');
        geometry.computeVertexNormals();
        const mesh = new THREE.InstancedMesh(geometry,deps.entityMaterial(info.color_srgb),Math.max(1,info.instances));
        mesh.name = `scatter_${info.id}`;
        mesh.frustumCulled = false;
        meshes.push({mesh,rows,info});
        signal.throwIfAborted();
      }
      state.classMat = classMat;
      state.meshes = meshes;
      for (const {mesh} of meshes) group.add(mesh);
      setCounts();
      return true;
    } catch (error) {
      disposeResource(classMat,meshes);
      throw error;
    }
  }

  function setCounts() {
    const counts = (state.prof && state.prof.scatter && state.prof.scatter.instances) || {};
    for (const it of state.meshes) it.mesh.count = Math.min(counts[it.info.id] || 0, it.info.instances);
  }

  return {
    group,
    get loaded() { return state.meshes.length > 0; },
    get classMaterial() { return state.classMat; },
    setTile(tile) {
      if (state.tile?.tile_id === tile?.tile_id) { state.tile = tile; return; }
      state.controller.abort();
      disposeResource(state.classMat,state.meshes);
      Object.assign(state,{tile,prof:null,loading:null,classMat:null,meshes:[],controller:new AbortController()});
      group.visible = false;
    },
    // Resolves when both views can draw. Returns false when the tile has no scatter block.
    ensure() {
      if (!state.tile || !state.tile.scatter) return Promise.resolve(false);
      if (!state.loading) {
        const {tile,controller} = state;
        state.loading = load(tile,controller.signal).catch(error => {
          if (controller.signal.aborted) return false;
          state.loading = null;
          throw error;
        });
      }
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
