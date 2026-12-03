// One-metre MGRS for the supported northern UTM tile context.
const COLUMNS = ['ABCDEFGH', 'JKLMNPQR', 'STUVWXYZ'];
const ROWS = 'ABCDEFGHJKLMNPQRSTUV';
export function mgrsOf(tile, easting, northing) {
  if (!tile.mgrs) return null;
  const zone=tile.crs?.zone;
  const match=/^(\d{1,2})([NPQRSTUVWX])$/.exec(tile.mgrs.gzd ?? '');
  if (!Number.isInteger(zone) || zone<1 || zone>60 || !match || Number(match[1])!==zone ||
      tile.crs.epsg!==32600+zone || !Number.isFinite(easting) || easting<100000 || easting>=900000 ||
      !Number.isFinite(northing) || northing<0 || northing>=10000000) throw new Error('Invalid northern UTM/MGRS context');
  const col=COLUMNS[(zone-1)%3][Math.floor(easting/100000)-1];
  const row=ROWS[(Math.floor(northing/100000)+(zone%2===0?5:0))%20];
  const digits=value=>String(Math.floor(value%100000)).padStart(5,'0');
  return `${tile.mgrs.gzd}${col}${row}${digits(easting)}${digits(northing)}`;
}
