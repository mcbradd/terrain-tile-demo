const MAGIC = [0x93, 0x4e, 0x55, 0x4d, 0x50, 0x59];

export function parseNpySourceGrid(bytes, expectedShape) {
  if (!(bytes instanceof Uint8Array) || !MAGIC.every((value,index) => bytes[index] === value) ||
      bytes[6] !== 1 || bytes[7] !== 0 || bytes.length < 10) throw new Error('Unsupported canonical grid header');
  const view = new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
  const length = view.getUint16(8,true);
  const offset = length + 10;
  const shape = /\{'descr': '<f4', 'fortran_order': False, 'shape': \((\d+), (\d+)\), \}[ \t]*\n$/
    .exec(new TextDecoder().decode(bytes.subarray(10,offset)));
  if (!shape || expectedShape.length !== 2 || expectedShape[0] !== Number(shape[1]) ||
      expectedShape[1] !== Number(shape[2]) || bytes.length !== offset + expectedShape[0] * expectedShape[1] * 4) {
    throw new Error('Canonical grid storage does not match its descriptor');
  }
  const count = expectedShape[0] * expectedShape[1];
  if (new Uint8Array(new Uint32Array([1]).buffer)[0] === 1 && (bytes.byteOffset + offset) % 4 === 0) {
    return new Float32Array(bytes.buffer,bytes.byteOffset + offset,count);
  }
  const values = new Float32Array(count);
  for (let i = 0; i < count; i += 1) values[i] = view.getFloat32(offset + 4*i,true);
  return values;
}

const expectedVertical = 'NAVD88';
const sameList = (first,second) => Array.isArray(first) && first.length === second.length &&
  first.every((value,index) => value === second[index]);

export function validateSourceDescriptor(record,tile) {
  const geometry = tile.terrain_geometry;
  const extent = tile.extent_m;
  if (!geometry || record?.schema !== 1 || record.kind !== 'canonical-source-grid' || record.aoi !== tile.tile_id ||
      record.file !== 'source-grid.npy' || record.format !== 'npy-float32le-row-major' ||
      !/^[a-f0-9]{64}$/.test(record.sha256) || record.sha256 !== geometry.grid_sha256 ||
      !Number.isSafeInteger(record.bytes) || record.bytes <= 0 || record.bytes > 6*1024*1024 ||
      !sameList(record.shape,[1152,1152]) || !sameList(record.origin_center_xz_m,geometry.grid_origin_xz_m) ||
      !sameList(record.bounds_xz_m,[0,0,extent,extent]) || record.cell_m !== geometry.cell_m ||
      record.diagonal !== 'ne-sw' || record.diagonal !== geometry.diagonal || record.crs?.epsg !== tile.crs.epsg ||
      record.crs.vertical_datum !== expectedVertical || tile.crs.vertical_datum !== expectedVertical ||
      record.crs.horizontal_units !== 'm' || record.crs.vertical_units !== 'm' ||
      record.registration?.easting_at_x0 !== tile.origin.E0 || record.registration.northing_at_z0 !== tile.origin.N_top ||
      record.registration.column_direction !== 'east' || record.registration.row_direction !== 'south' ||
      record.source?.crop_sha256 !== tile.source.crop_sha256 || record.nodata?.encoding !== 'NaN') {
    throw new Error('Canonical grid metadata does not match the active place');
  }
  return record;
}

export async function loadSourceAnalysis({tile,fetchDescriptor,fetchPayload,signal}) {
  const descriptor = validateSourceDescriptor(await fetchDescriptor(signal),tile);
  const bytes = await fetchPayload(descriptor,signal);
  signal.throwIfAborted();
  const [height,width] = descriptor.shape;
  const [originX,originZ] = descriptor.origin_center_xz_m;
  const grid = {version:1,diagonal:descriptor.diagonal,sha256:descriptor.sha256,width,height,originX,originZ,
    cellM:descriptor.cell_m,bounds:descriptor.bounds_xz_m,values:parseNpySourceGrid(bytes,descriptor.shape)};
  const {vertical_uncertainty_m:value,vertical_uncertainty_basis:basis} = descriptor.source;
  const known = typeof basis === 'string' && basis.trim() && Number.isFinite(value) && value >= 0 &&
    basis === tile.source.vertical_uncertainty_basis && value === tile.source.vertical_uncertainty_m;
  return {grid, descriptor, crs:'EPSG:' + descriptor.crs.epsg, assumptions:{uncertaintyM:known ? value : null,
    uncertaintyBasis:known ? basis : null, approximationM:0,clearanceM:0}};
}
