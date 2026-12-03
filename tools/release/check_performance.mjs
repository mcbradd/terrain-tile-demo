import {parseArgs} from 'node:util';
import {readFile,stat,writeFile} from 'node:fs/promises';
import {evaluateRawCapture} from '../capture/performance/raw_acceptance.mjs';
import {restoreCapture} from '../capture/performance/archive.mjs';
import {rankSustainedWorkloads} from '../capture/performance/timing.mjs';
import {checkPerformanceSurface} from './check_performance_surface.mjs';
import {hasJsHeapObservation} from './check_streaming_diagnostics.mjs';
async function boundedJson(path,maximum){
  const info=await stat(path);
  if(!info.isFile()||info.size>maximum)throw new Error('Input exceeds bounded JSON size');
  return JSON.parse(await readFile(path,'utf8'));
}
const {values} = parseArgs({options:{raw:{type:'string'},plan:{type:'string'},rank:{type:'string'},out:{type:'string'}}});
let result;
if(values.rank&&values.out&&!values.raw&&!values.plan){
  const groups=await boundedJson(values.rank,1024*1024);
  const rankings=Object.fromEntries(Object.entries(groups).map(([key,items])=>[key,rankSustainedWorkloads(items)]));
  result={status:'pass',rankings};
}else{
  if(!values.raw||!values.plan||!values.out||values.rank)throw new Error('Require --raw, --plan and --out; or --rank and --out');
  const raw=restoreCapture(await boundedJson(values.raw,128*1024*1024));
  const plan=await boundedJson(values.plan,1024*1024);
  result=evaluateRawCapture(raw,plan);
  if(result.status==='pass'){
    result.errors.push(...checkPerformanceSurface(raw,plan));
    if(!hasJsHeapObservation(raw.jsHeap))result.errors.push('missing_separate_js_heap_observation');
    if(result.errors.length)result.status='fail';
  }
}
await writeFile(values.out,JSON.stringify(result)+'\n',{flag:'wx'});
console.log(JSON.stringify({status:result.status,errors:result.errors}));
process.exitCode=result.status==='pass'?0:1;
