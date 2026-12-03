import {denseArray} from './validation.mjs';

const FORMAT = 'indexed-frame-records-v1';
const MAX_FRAMES = 120_000;
const FIELDS = ['context', 'scene', 'whole', 'effective', 'viewport', 'drawingBuffer', 'resources', 'camera'];

function checkRows(rows) {
  if (!denseArray(rows) || rows.length > MAX_FRAMES ||
      rows.some(row => !row || typeof row !== 'object' || Array.isArray(row))) {
    throw new Error('Invalid bounded frame records');
  }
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
  return {...raw, samples: {format: FORMAT, dictionaries, records}};
}

export function restoreCapture(archive) {
  if (Array.isArray(archive?.samples)) {
    checkRows(archive.samples);
    return archive;
  }
  const {format, dictionaries, records} = archive?.samples ?? {};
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
  return {...archive, samples};
}
