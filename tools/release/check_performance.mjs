import {parseArgs} from 'node:util';
import {readFile,stat,writeFile} from 'node:fs/promises';
import {evaluateRawCapture} from '../capture/performance/raw_acceptance.mjs';

const {values} = parseArgs({options:{raw:{type:'string'},plan:{type:'string'},out:{type:'string'}}});
if(!values.raw||!values.plan||!values.out)throw new Error('Require --raw, --plan and --out');
async function boundedJson(path,maximum){
  const info=await stat(path);
  if(!info.isFile()||info.size>maximum)throw new Error('Input exceeds bounded JSON size');
  return JSON.parse(await readFile(path,'utf8'));
}
const raw=await boundedJson(values.raw,128*1024*1024);
const plan=await boundedJson(values.plan,1024*1024);
const result=evaluateRawCapture(raw,plan);
await writeFile(values.out,JSON.stringify(result)+'\n',{flag:'wx'});
console.log(JSON.stringify({status:result.status,errors:result.errors}));
process.exitCode=result.status==='pass'?0:1;
