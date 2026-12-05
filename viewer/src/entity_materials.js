import { AmbientLight, DirectionalLight, Group, NoColorSpace, SRGBColorSpace } from 'three';
import { decodePortableGlb } from './portable_validation.js';

const MAPS = {
  base_color: 'map', normal: 'normalMap', occlusion: 'aoMap',
  metallic_roughness: 'roughnessMap',
};

function requireMaterial(material, descriptor) {
  if (!material?.isMeshStandardMaterial || Array.isArray(material)) {
    throw new Error('Portable asset requires one loaded glTF PBR material');
  }
  for (const [role, property] of Object.entries(MAPS)) {
    const texture = material[property];
    const supplied = texture?.isTexture === true;
    if (supplied !== Boolean(descriptor.maps[role])) throw new Error(`Portable PBR channel mismatch: ${role}`);
    if (supplied && texture.colorSpace !== (role === 'base_color' ? SRGBColorSpace : NoColorSpace)) {
      throw new Error(`Portable PBR color space mismatch: ${role}`);
    }
  }
  if (!material.metalnessMap?.isTexture || material.metalnessMap !== material.roughnessMap) {
    throw new Error('Portable roughness and metalness must share the packed texture');
  }
}

export function createEntityLighting() {
  const rig = new Group();
  rig.add(new AmbientLight(0xc7d5d6, .8));
  const key = new DirectionalLight(0xffead1, 1.8);
  key.position.set(-1.5, 2, -.8);
  rig.add(key);
  return rig;
}

export function disposeEntityMaterial(material) {
  if (material.userData.portableOwned) {
    const maps = new Set(Object.values(MAPS).map(name => material[name]).filter(Boolean));
    const images = new Set([...maps].map(texture => texture.source?.data));
    for (const texture of maps) texture.dispose();
    for (const image of images) image?.close?.();
    material.userData.portableOwned = false;
  }
  material.dispose();
}

async function sha256(data) {
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', data))]
    .map(byte => byte.toString(16).padStart(2, '0')).join('');
}

async function verifyEmbeddedMaps(document, binary, material) {
  const definition = document.materials?.[0];
  const packed = definition?.pbrMetallicRoughness;
  const bindings = {
    base_color: packed?.baseColorTexture, normal: definition?.normalTexture,
    metallic_roughness: packed?.metallicRoughnessTexture, occlusion: definition?.occlusionTexture,
  };
  await Promise.all(Object.entries(bindings).map(async ([role, binding]) => {
    const expected = material.maps[role];
    if (!binding && !expected) return;
    const texture = document.textures?.[binding?.index];
    const image = document.images?.[texture?.source];
    const range = document.bufferViews?.[image?.bufferView];
    const start = range?.byteOffset ?? 0;
    const length = range?.byteLength;
    if (!expected || !binding || (binding.texCoord ?? 0) !== 0 || image?.mimeType !== expected.mime ||
        !['image/png', 'image/jpeg'].includes(image?.mimeType) ||
        range?.buffer !== 0 || !Number.isSafeInteger(start) || start < 0 ||
        !Number.isSafeInteger(length) || length < 33 || start + length > binary.byteLength) {
      throw new Error(`Invalid embedded portable resource: ${role}`);
    }
    const png = binary.subarray(start, start + length);
    const header = new DataView(png.buffer, png.byteOffset, 26);
    const invalidPng = image.mimeType === 'image/png' && (header.getUint32(0) !== 0x89504e47 || header.getUint32(4) !== 0x0d0a1a0a ||
        header.getUint32(12) !== 0x49484452 || header.getUint32(16) !== material.atlas.width ||
        header.getUint32(20) !== material.atlas.height);
    if (invalidPng || await sha256(png) !== expected.sha256) {
      throw new Error(`Embedded portable image differs from its descriptor: ${role}`);
    }
  }));
}

export async function loadPbrEntity(loader, bytes, descriptor, lod, {scenePlacement = false} = {}) {
  if (descriptor.schema !== 2 || descriptor.material?.model !== 'gltf_metallic_roughness' ||
      !['scene', 'inspection_only'].includes(descriptor.usage_domain) ||
      scenePlacement && descriptor.usage_domain !== 'scene') {
    throw new Error('Unsupported portable asset descriptor or placement');
  }
  const payload = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  const digest = await sha256(payload);
  if (bytes.byteLength !== lod.bytes || digest !== lod.sha256 ||
      !descriptor.lods.some(ref => ref.n === lod.n && ref.file === lod.file && ref.sha256 === lod.sha256)) {
    throw new Error('Portable asset GLB differs from its descriptor');
  }
  const {document, binary} = decodePortableGlb(bytes);
  if (document.buffers?.length !== 1 || document.buffers[0].uri != null ||
      !Array.isArray(document.images) || document.images.some(image => image.uri != null)) {
    throw new Error('Portable asset must use embedded resources');
  }
  const materialDescriptor = lod.material ?? descriptor.material;
  await verifyEmbeddedMaps(document, binary, materialDescriptor);
  const {scene} = await loader.parseAsync(payload, '');
  scene.updateMatrixWorld(true);
  const meshes = [];
  scene.traverse(object => { if (object.isMesh) meshes.push(object); });
  try {
    if (meshes.length !== 1) throw new Error('Expected exactly one portable asset mesh');
    const mesh = meshes[0];
    requireMaterial(mesh.material, materialDescriptor);
    const geometry = mesh.geometry.applyMatrix4(mesh.matrixWorld);
    if (lod.original_export || lod.fit_to_bounds) {
      // Placement only: the downloaded/exported GLB is never rewritten.
      const placement = lod.placement;
      if (placement) geometry.rotateY(placement.yaw_degrees * Math.PI / 180);
      geometry.computeBoundingBox();
      const {min, max} = geometry.boundingBox;
      const axes = ['x', 'y', 'z'];
      // Use one physical height calibration for every axis, including reduced
      // original-coordinate meshes. Fitting each extent independently squashes models.
      const uniformScale = (descriptor.bbox_m.max[1] - descriptor.bbox_m.min[1]) / (max.y - min.y);
      if (!Number.isFinite(uniformScale) || uniformScale <= 0) throw new Error('Invalid original export bounds');
      const scale = axes.map(() => uniformScale);
      const offset = axes.map((axis, i) => {
        if (axis === 'y') return descriptor.bbox_m.min[i] - min[axis] * uniformScale;
        const targetCenter = (descriptor.bbox_m.min[i] + descriptor.bbox_m.max[i]) / 2;
        return targetCenter - (min[axis] + max[axis]) / 2 * uniformScale;
      });
      geometry.scale(...scale);
      geometry.translate(...offset);
      geometry.computeBoundingBox();
      geometry.computeBoundingSphere();
    }
    mesh.material.userData.portableOwned = true;
    return {geometry, material: mesh.material};
  } catch (error) {
    for (const mesh of meshes) {
      mesh.geometry.dispose();
      for (const material of [].concat(mesh.material)) {
        material.userData.portableOwned = true;
        disposeEntityMaterial(material);
      }
    }
    throw error;
  }
}
