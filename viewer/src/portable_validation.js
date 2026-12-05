// The studio's portable rule evaluates the selected GLB bytes locally.
const GLB = 0x46546c67;
const JSON_CHUNK = 0x4e4f534a;
const BIN_CHUNK = 0x004e4942;
const INDEX_WIDTH = {5121: 1, 5123: 2, 5125: 4};

function entry(items, index) {
  if (!Array.isArray(items) || !Number.isInteger(index) || index < 0 || index >= items.length) {
    throw new Error('Invalid GLB reference');
  }
  return items[index];
}

export function decodePortableGlb(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.byteLength < 28 || view.getUint32(0, true) !== GLB || view.getUint32(4, true) !== 2 ||
      view.getUint32(8, true) !== view.byteLength || view.getUint32(16, true) !== JSON_CHUNK) {
    throw new Error('Expected a portable GLB with JSON and BIN chunks');
  }
  const jsonLength = view.getUint32(12, true);
  const binHeader = 20 + jsonLength;
  if (!jsonLength || jsonLength % 4 || binHeader + 8 > bytes.byteLength ||
      view.getUint32(binHeader + 4, true) !== BIN_CHUNK ||
      binHeader + 8 + view.getUint32(binHeader, true) !== bytes.byteLength) {
    throw new Error('Invalid GLB chunk sizes');
  }
  const document = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(bytes.subarray(20, binHeader)));
  return {document, binary: bytes.subarray(binHeader + 8)};
}

function triangleData(bytes) {
  const {document, binary} = decodePortableGlb(bytes);
  if (document.meshes?.length !== 1 || document.meshes[0].primitives?.length !== 1 ||
      document.buffers?.length !== 1 || document.buffers[0].uri != null) {
    throw new Error('Expected one portable mesh and primitive');
  }
  const primitive = document.meshes[0].primitives[0];
  if (primitive.mode != null && primitive.mode !== 4) throw new Error('Expected indexed triangles');
  const position = entry(document.accessors, primitive.attributes?.POSITION);
  const indices = entry(document.accessors, primitive.indices);
  const buffer = entry(document.bufferViews, indices.bufferView);
  const size = INDEX_WIDTH[indices.componentType];
  const count = indices.count;
  const offset = indices.byteOffset ?? 0;
  const start = buffer.byteOffset ?? 0;
  const bufferLength = document.buffers[0].byteLength;
  if (!size || indices.type !== 'SCALAR' || indices.sparse || buffer.buffer !== 0 || buffer.byteStride ||
      ![offset, start, buffer.byteLength, bufferLength].every(n => Number.isSafeInteger(n) && n >= 0) ||
      !Number.isSafeInteger(count) || count < 3 || count % 3 || offset + count * size > buffer.byteLength ||
      start + buffer.byteLength > bufferLength || bufferLength > binary.byteLength ||
      !Number.isSafeInteger(position.count) || position.count < 3) {
    throw new Error('Invalid triangle index accessor');
  }
  const values = new DataView(binary.buffer, binary.byteOffset + start + offset, count * size);
  const read = size === 1 ? 'getUint8' : (size === 2 ? 'getUint16' : 'getUint32');
  for (let index = 0; index < count; index++) {
    if (values[read](index * size, true) >= position.count) throw new Error('Triangle index is outside the mesh');
  }
  return {document, binary, primitive, indices, start: start + offset, size};
}

export function makeTriangleFailureFixture(correctedBytes, triangleLimit) {
  const {document, binary, primitive, indices, start, size} = triangleData(correctedBytes);
  const indexBytes = indices.count * size;
  const addedTriangles = triangleLimit === undefined ? 1 : triangleLimit + 1 - indices.count / 3;
  if (!Number.isSafeInteger(addedTriangles) || addedTriangles < 1 || addedTriangles > 7000) {
    throw new Error('Over-budget fixture triangle delta is invalid');
  }
  const added = new Uint8Array(indexBytes + addedTriangles * 3 * size);
  added.set(binary.subarray(start, start + indexBytes));
  const triangle = binary.subarray(start, start + 3 * size);
  for (let offset = indexBytes; offset < added.byteLength; offset += triangle.byteLength) added.set(triangle, offset);
  const byteOffset = binary.byteLength;
  const binLength = Math.ceil((byteOffset + added.byteLength) / 4) * 4;
  document.buffers[0].byteLength = binLength;
  document.bufferViews.push({buffer: 0, byteOffset, byteLength: added.byteLength, target: 34963});
  document.accessors[primitive.indices] = {
    ...indices, bufferView: document.bufferViews.length - 1, byteOffset: 0, count: indices.count + addedTriangles * 3,
  };
  const jsonBytes = new TextEncoder().encode(JSON.stringify(document));
  const jsonLength = Math.ceil(jsonBytes.byteLength / 4) * 4;
  const result = new Uint8Array(28 + jsonLength + binLength);
  const view = new DataView(result.buffer);
  [GLB, 2, result.byteLength, jsonLength, JSON_CHUNK].forEach((value, index) => view.setUint32(index * 4, value, true));
  result.fill(32, 20, 20 + jsonLength);
  result.set(jsonBytes, 20);
  view.setUint32(20 + jsonLength, binLength, true);
  view.setUint32(24 + jsonLength, BIN_CHUNK, true);
  result.set(binary, 28 + jsonLength);
  result.set(added, 28 + jsonLength + byteOffset);
  return result;
}

export function evaluatePortableTriangleLimit(bytes, limit) {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('Expected a positive triangle limit');
  const rule = 'ENTD-01';
  try {
    const measured = triangleData(bytes).indices.count / 3;
    const status = measured <= limit ? 'pass' : 'fail';
    return {
      rule, status, measured, limit, unit: 'triangles', region: 'LOD 2 mesh',
      reason: status === 'pass' ? 'Triangle count fits the LOD limit.' : 'Triangle count exceeds the LOD limit.',
    };
  } catch (error) {
    return {rule, status: 'invalid', measured: null, limit, unit: 'triangles', region: 'LOD 2 mesh', reason: error.message};
  }
}
