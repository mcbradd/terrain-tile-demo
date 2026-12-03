import {readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {parseArgs} from 'node:util';
import {sha256} from './experience_identity.mjs';
import {STARTUP_AOIS,STARTUP_BOUNDARY,STARTUP_KIND,STARTUP_PROFILE,checkStartupCase,startupContract,startupSurface} from './startup_observation.mjs';

const {values} = parseArgs({options:{candidate:{type:'string'},raw:{type:'string'},plan:{type:'string'},
  out:{type:'string'},contract:{type:'boolean'}}});
const contract = await startupContract();
const read = async path => JSON.parse((await readFile(path)).toString('utf-8'));
const descriptorFor = aoi => read(join(values.candidate,'data',aoi,'startup.json'));
if (values.contract) {
  const scopes = {};
  if (values.candidate) {
    for (const aoi of STARTUP_AOIS) {
      const descriptor = await descriptorFor(aoi);
      if (descriptor.aoi !== aoi) throw new Error('Wrong startup descriptor AOI');
      scopes[aoi] = {boundary:STARTUP_BOUNDARY,active_surface_id:startupSurface(aoi,descriptor).active_surface_id};
    }
  }
  console.log(JSON.stringify({...contract,profile:STARTUP_PROFILE,scopes}));
  process.exit(0);
}
if (!values.candidate || !values.raw || !values.plan || !values.out) throw new Error('Use --candidate, --raw, --plan and --out');
const plan = await read(values.plan);
const raw = await read(values.raw);
const physicalManifest = await readFile(join(values.candidate,'content-manifest.json'));
const manifest = JSON.parse(physicalManifest.toString('utf-8'));
const runtimeFiles = Object.fromEntries(manifest.files.filter(row => row.scope === 'runtime').map(row=>[row.path,row.sha256]));
if (raw?.schema !== 1 || raw.kind !== STARTUP_KIND || raw.content_id !== plan.content_id ||
    raw.source_sha !== plan.source_sha || raw.content_manifest_sha256 !== plan.content_manifest_sha256 ||
    raw.checker_hash !== contract.checkerHash || raw.workload_hash !== contract.workloadHash ||
    manifest.content_id !== plan.content_id || sha256(physicalManifest) !== plan.content_manifest_sha256 ||
    !Array.isArray(raw.cases) || raw.cases.length !== STARTUP_AOIS.length ||
    !STARTUP_AOIS.every(aoi => raw.cases.filter(row => row?.aoi === aoi).length === 1)) {
  throw new Error('Startup proof does not identify the independently frozen runtime or both planned AOIs');
}
const results = {};
for (const aoi of STARTUP_AOIS) {
  const {row} = raw.cases.find(record => record.aoi === aoi);
  const descriptor = await descriptorFor(aoi);
  results[aoi] = checkStartupCase(row,{aoi,descriptor,runtimeFiles,reference:plan.reference});
}
const status = Object.values(results).every(row => row.status === 'pass') ? 'pass' : 'fail';
await writeFile(values.out,JSON.stringify({schema:1,status,profile:STARTUP_PROFILE,...contract,cases:results},null,2)+'\n',{flag:'wx'});
process.exitCode = status === 'pass' ? 0 : 1;
