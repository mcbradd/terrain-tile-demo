import {createHash} from 'node:crypto';
import {denseArray} from './validation.mjs';

const FORMAT = 'indexed-frame-records-v1';
const MAX_FRAMES = 120_000;
export const MAX_UNCOMPRESSED_BYTES = 192 * 1024 * 1024;
const MAX_FRAME_BYTES = 64 * 1024;
const FIELDS = ['context', 'scene', 'whole', 'effective', 'viewport', 'drawingBuffer', 'resources', 'camera'];

function checkRows(rows) {
  if (!denseArray(rows) || rows.length > MAX_FRAMES ||
      rows.some(row => !row || typeof row !== 'object' || Array.isArray(row))) {
    throw new Error('Invalid bounded frame records');
  }
}

function captureDigest(raw) {
  const hash = createHash('sha256');
  let bytes = 0;
  function append(value) {
    bytes += Buffer.byteLength(value);
    if (bytes > MAX_UNCOMPRESSED_BYTES) throw new Error('Decoded capture exceeds its size limit');
    hash.update(value);
  }
  append('{');
  for (const [index, [name, value]] of Object.entries(raw).entries()) {
    if (index > 0) append(',');
    append(JSON.stringify(name) + ':');
    if (name !== 'samples') {
      append(JSON.stringify(value));
      continue;
    }
    append('[');
    for (const [frameIndex, frame] of value.entries()) {
      const row = JSON.stringify(frame);
      if (Buffer.byteLength(row) > MAX_FRAME_BYTES) throw new Error('Decoded frame exceeds its size limit');
      if (frameIndex > 0) append(',');
      append(row);
    }
    append(']');
  }
  append('}\n');
  return hash.digest('hex');
}

// The recording keeps every sample. Repeated renderer inventory and camera values
// are stored once, with a checked table index in each original frame position.
export function compactCapture(raw) {
  const rows = raw.samples;
  checkRows(rows);
  const tables = Object.fromEntries(FIELDS.map(field => [field, {values: [], indices: new Map()}]));
  const records = rows.map(row => {
    const record = {...row};
    for (const [field, table] of Object.entries(tables)) {
      if (!Object.hasOwn(row, field)) continue;
      const key = JSON.stringify(row[field]);
      if (!table.indices.has(key)) {
        table.indices.set(key, table.values.length);
        table.values.push(row[field]);
      }
      record[field] = table.indices.get(key);
    }
    return record;
  });
  const dictionaries = Object.fromEntries(Object.entries(tables).map(([field, table]) => [field, table.values]));
  return {...raw, samples: {format: FORMAT, uncompressedSha256: captureDigest(raw), dictionaries, records}};
}

export function restoreCapture(archive) {
  if (Array.isArray(archive?.samples)) {
    checkRows(archive.samples);
    return archive;
  }
  const {format, dictionaries, records, uncompressedSha256} = archive?.samples ?? {};
  if (format !== FORMAT || !dictionaries || Object.keys(dictionaries).length !== FIELDS.length) {
    throw new Error('Unknown frame archive format');
  }
  checkRows(records);
  for (const field of FIELDS) {
    if (!denseArray(dictionaries[field]) || dictionaries[field].length > records.length) {
      throw new Error('Invalid frame dictionary');
    }
  }
  const samples = records.map(record => {
    const row = {...record};
    for (const field of FIELDS) {
      if (!Object.hasOwn(record, field)) continue;
      const index = record[field];
      if (!Number.isSafeInteger(index) || index < 0 || index >= dictionaries[field].length) {
        throw new Error('Invalid frame dictionary index');
      }
      row[field] = dictionaries[field][index];
    }
    return row;
  });
  const restored = {...archive, samples};
  if (uncompressedSha256 !== captureDigest(restored)) throw new Error('Decoded capture digest differs');
  return restored;
}
