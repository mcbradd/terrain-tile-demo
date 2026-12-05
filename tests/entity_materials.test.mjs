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

test('authored generator LOD 2 respects its revision budget and rejects one triangle over the limit', () => {
  const {descriptor, lod, bytes} = asset('ent_generator_portable_a', 2);
  // Revision 16 has an independently approved 500-triangle cap in entity_lods.toml.
  assert.equal(descriptor.revision, 16);
  assert.equal(lod.tris, 412);
  const limit = 500;
  const before = evaluatePortableTriangleLimit(bytes, limit);
  const boundary = evaluatePortableTriangleLimit(makeTriangleFailureFixture(bytes, limit - 1), limit);
  const failure = evaluatePortableTriangleLimit(makeTriangleFailureFixture(bytes, limit), limit);
  const repaired = evaluatePortableTriangleLimit(bytes, limit);
  assert.equal(before.status, 'pass');
  assert.equal(before.measured, lod.tris);
  assert.equal(boundary.status, 'pass');
  assert.equal(boundary.measured, limit);
  assert.equal(failure.status, 'fail');
  assert.equal(failure.measured, limit + 1);
  assert.deepEqual(repaired, before);
  assert.equal(evaluatePortableTriangleLimit(bytes.subarray(0, bytes.length - 8), limit).status, 'invalid');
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
