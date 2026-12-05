import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {BoxGeometry, MeshStandardMaterial, Mesh, Scene, SRGBColorSpace, Texture} from 'three';
import {loadPbrEntity, disposeEntityMaterial} from '../viewer/src/entity_materials.js';
import {evaluatePortableTriangleLimit, makeTriangleFailureFixture} from '../viewer/src/portable_validation.js';

function asset(id, n) {
  const folder = new URL(`../assets/entities/${id}/export/`, import.meta.url);
  const descriptor = JSON.parse(readFileSync(new URL('entity.json', folder), 'utf8'));
  const lod = descriptor.lods[n];
  const bytes = readFileSync(new URL(lod.file, folder));
  return {descriptor, lod, bytes};
}

test('actual authored LOD 2 yields a fresh failure above the 500-triangle demo limit', () => {
  const {bytes, lod} = asset('ent_generator_portable_a', 2);
  const before = evaluatePortableTriangleLimit(bytes, 500);
  const failure = evaluatePortableTriangleLimit(makeTriangleFailureFixture(bytes, 500), 500);
  const repaired = evaluatePortableTriangleLimit(bytes, 500);
  assert.equal(before.status, 'pass');
  assert.equal(before.measured, lod.tris);
  assert.equal(failure.status, 'fail');
  assert.equal(failure.measured, 501);
  assert.deepEqual(repaired, before);
  assert.equal(evaluatePortableTriangleLimit(bytes.subarray(0, bytes.length - 8), 500).status, 'invalid');
});

function mockLoader(pbr = true) {
  const material = new MeshStandardMaterial();
  if (pbr) {
    material.map = new Texture();
    material.map.colorSpace = SRGBColorSpace;
    material.normalMap = new Texture();
    material.metalnessMap = material.roughnessMap = new Texture();
  }
  const scene = new Scene();
  scene.add(new Mesh(new BoxGeometry(), material));
  return {parseAsync: async () => ({scene}), material};
}

test('adapter keeps assigned portable material and disposes its three unique maps once', async () => {
  const {descriptor, lod, bytes} = asset('ent_generator_portable_a', 1);
  const loader = mockLoader();
  const result = await loadPbrEntity(loader, bytes, descriptor, lod, {scenePlacement: true});
  assert.equal(result.material, loader.material);
  let disposed = 0;
  for (const texture of [result.material.map, result.material.normalMap, result.material.roughnessMap]) {
    texture.addEventListener('dispose', () => disposed++);
  }
  disposeEntityMaterial(result.material);
  assert.equal(disposed, 3);
  result.geometry.dispose();
});

test('adapter rejects hash and missing channel mismatches and scan placement', async () => {
  const {descriptor, lod, bytes} = asset('ent_generator_portable_a', 1);
  await assert.rejects(loadPbrEntity(mockLoader(false), bytes, descriptor, lod), /channel mismatch/);
  const tampered = Buffer.from(bytes); tampered[tampered.length - 1] ^= 1;
  await assert.rejects(loadPbrEntity(mockLoader(), tampered, descriptor, lod), /differs from its descriptor/);
  const alteredDescriptor = structuredClone(descriptor);
  alteredDescriptor.material.maps.normal.sha256 = '0'.repeat(64);
  await assert.rejects(loadPbrEntity(mockLoader(), bytes, alteredDescriptor, lod), /embedded portable image.*normal/i);
  const scan = asset('ent_scan_avocado_a', 1);
  await assert.rejects(loadPbrEntity(mockLoader(), scan.bytes, scan.descriptor, scan.lod, {scenePlacement: true}),
                       /unsupported portable asset/i);
});


test('original-coordinate LODs preserve proportions even without placement flags', async () => {
  for (const flag of ['original_export', 'fit_to_bounds']) {
    const {descriptor, lod, bytes} = asset('ent_generator_portable_a', 1);
    lod[flag] = true;
    descriptor.bbox_m = {min:[-4,0,-1],max:[4,3,1]};
    const loader = mockLoader();
    const result = await loadPbrEntity(loader, bytes, descriptor, lod);
    result.geometry.computeBoundingBox();
    const {min,max} = result.geometry.boundingBox;
    assert.deepEqual([max.x-min.x,max.y-min.y,max.z-min.z],[3,3,3]);
    assert.equal(min.y,0);
    assert.equal(min.x+max.x,0);
    assert.equal(min.z+max.z,0);
    result.geometry.dispose();disposeEntityMaterial(result.material);
  }
});
