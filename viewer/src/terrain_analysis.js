// C06 terrain-only source-grid analysis; no vegetation, structures or sensor model.
// The reference consists of nodes at origin + index*cellM, diagonal NE to SW.
const finitePoint = p => p && ['x', 'y', 'z'].every(k => Number.isFinite(p[k]));
function validateGrid(grid) {
  if (!grid || grid.version !== 1 || grid.diagonal !== 'ne-sw' ||
      !/^[a-f0-9]{64}$/.test(grid.sha256) || !Number.isInteger(grid.width) || grid.width < 2 ||
      !Number.isInteger(grid.height) || grid.height < 2 || !Number.isFinite(grid.cellM) || grid.cellM <= 0 ||
      !Number.isFinite(grid.originX) || !Number.isFinite(grid.originZ) ||
      grid.values?.length !== grid.width * grid.height) throw new Error('Invalid canonical terrain grid');
  if (grid.bounds) {
    const [west,north,east,south] = grid.bounds;
    if (grid.bounds.length !== 4 || !grid.bounds.every(Number.isFinite) || west < grid.originX || north < grid.originZ ||
        east > grid.originX+(grid.width-1)*grid.cellM || south > grid.originZ+(grid.height-1)*grid.cellM ||
        east < west || south < north) throw new Error('Invalid canonical terrain bounds');
  }
}
function horizontalBounds(grid) {
  return grid.bounds ?? [grid.originX,grid.originZ,grid.originX+(grid.width-1)*grid.cellM,
    grid.originZ+(grid.height-1)*grid.cellM];
}

function contains(grid,x,z) {
  const [west,north,east,south] = horizontalBounds(grid);
  return Number.isFinite(x) && Number.isFinite(z) && x >= west && x <= east && z >= north && z <= south;
}

export function sampleTerrainGrid(grid,x,z) {
  validateGrid(grid);
  return contains(grid,x,z) ? heightAt(grid,x,z) : null;
}

function heightAt(grid, x, z) {
  const fx=(x-grid.originX)/grid.cellM, fz=(z-grid.originZ)/grid.cellM;
  const epsilon=1e-10;
  // A point on a shared edge belongs to either closed triangle. Accept a valid
  // containing triangle; traversal midpoints still detect crossing a NoData area.
  for(const r of [Math.floor(fz),Math.floor(fz)-1])for(const c of [Math.floor(fx),Math.floor(fx)-1]) {
    if(r<0||c<0||r>=grid.height-1||c>=grid.width-1)continue;
    const u=fx-c,v=fz-r;
    if(u < -epsilon||v < -epsilon||u>1+epsilon||v>1+epsilon)continue;
    const a=grid.values[r*grid.width+c],b=grid.values[r*grid.width+c+1];
    const c0=grid.values[(r+1)*grid.width+c],d=grid.values[(r+1)*grid.width+c+1];
    if(u+v<=1+epsilon && [a,b,c0].every(Number.isFinite))return a+u*(b-a)+v*(c0-a);
    if(u+v>=1-epsilon && [b,c0,d].every(Number.isFinite))return d+(1-u)*(c0-d)+(1-v)*(b-d);
  }
  return null;
}
export function analyzeTerrainSegment(grid, start, end, {uncertaintyM=null, approximationM=0, clearanceM=0}={}) {
  validateGrid(grid);
  if (!finitePoint(start) || !finitePoint(end) ||
      !(uncertaintyM === null || Number.isFinite(uncertaintyM) && uncertaintyM>=0) ||
      !Number.isFinite(approximationM) || approximationM<0 || !Number.isFinite(clearanceM) || clearanceM<0) {
    throw new Error('Invalid analysis input or uncertainty');
  }
  const assumptions={model:'terrain-only',diagonal:grid.diagonal,sourceGridHash:grid.sha256,
    units:'m',uncertaintyM,approximationM,clearanceM,confidence:uncertaintyM===null?'unknown':'bounded'};
  const inside=p=>contains(grid,p.x,p.z);
  if (!inside(start)||!inside(end)) return {version:1,status:'indeterminate',reason:'outside_source',samples:[],assumptions};
  const dx=end.x-start.x,dy=end.y-start.y,dz=end.z-start.z;
  const distance=Math.hypot(dx,dz),points=[0,1];
  const add=t=>{if(t>0 && t<1)points.push(t);};
  for(let c=1;c<grid.width-1;c++) if(dx!==0)add((grid.originX+c*grid.cellM-start.x)/dx);
  for(let r=1;r<grid.height-1;r++) if(dz!==0)add((grid.originZ+r*grid.cellM-start.z)/dz);
  points.sort((a,b)=>a-b);
  const boundaries=[...new Set(points)];
  // In each crossed cell, insert the precise intersection with its diagonal.
  for(let i=1;i<boundaries.length;i++) {
    const midpoint=(boundaries[i-1]+boundaries[i])/2;
    const c=Math.min(grid.width-2,Math.floor((start.x+dx*midpoint-grid.originX)/grid.cellM));
    const r=Math.min(grid.height-2,Math.floor((start.z+dz*midpoint-grid.originZ)/grid.cellM));
    if(dx!==-dz) {
      const t=(grid.originX+grid.originZ+(c+r+1)*grid.cellM-start.x-start.z)/(dx+dz);
      if(t>boundaries[i-1] && t<boundaries[i])add(t);
    }
  }
  const count=Math.max(1,Math.ceil(distance/(grid.cellM/2)));
  for(let i=1;i<count;i++)points.push(i/count);
  // Midpoints identify NoData triangles even if a boundary chooses its neighbor.
  const splits=[...new Set(points)].sort((a,b)=>a-b);
  for(let i=1;i<splits.length;i++)points.push((splits[i-1]+splits[i])/2);
  const samples=[...new Set(points)].sort((a,b)=>a-b).map(t=>{
    const x=start.x+dx*t,z=start.z+dz*t,lineY=start.y+dy*t;
    const terrainY=heightAt(grid,x,z);
    return {t,distanceM:distance*t,x,z,lineY,terrainY,
      clearanceM:terrainY===null?null:lineY-terrainY-clearanceM};
  });
  if(samples.some(s=>s.terrainY===null))return {version:1,status:'indeterminate',reason:'nodata',samples,assumptions};
  const minimum=Math.min(...samples.map(s=>s.clearanceM));
  const bound=(uncertaintyM??0)+approximationM;
  const interval=[minimum-bound,minimum+bound];
  const status=interval[0]>0?'clear':interval[1]<0?'blocked':'indeterminate';
  return {version:1,status,reason:status==='indeterminate'?'clearance_interval_crosses_zero':null,
    minimumClearanceM:minimum,clearanceIntervalM:interval,samples,assumptions};
}
