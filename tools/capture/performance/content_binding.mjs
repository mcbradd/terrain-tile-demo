// Read-only binding of a capture endpoint to an independently supplied frozen manifest.
import {createHash} from 'node:crypto';
import {setTimeout as wait} from 'node:timers/promises';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const canonical = value => Array.isArray(value) ? `[${value.map(canonical).join(',')}]` :
  value && typeof value === 'object' ? `{${Object.keys(value).sort().map(key=>`${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}` : JSON.stringify(value);

export function validateBinding(manifest, expectedContentId, checkerHash, contentManifestSha256) {
  const identities=contentManifestSha256===undefined ? [expectedContentId,checkerHash] :
    [expectedContentId,checkerHash,contentManifestSha256];
  if (!identities.every(value=>/^[a-f0-9]{64}$/.test(value??'')) ||
      manifest?.schema !== 1 || manifest.kind !== 'content' || manifest.content_id !== expectedContentId ||
      !Array.isArray(manifest.files) || !manifest.files.length || manifest.files.length > 10000 ||
      hash(canonical({schema:manifest.schema,kind:manifest.kind,files:manifest.files})) !== expectedContentId)
    throw new Error('Invalid independent frozen content binding');
  const seen=new Set();
  for (const row of manifest.files) {
    const key=`${row.scope}/${row.path}`;
    if (!['source','runtime'].includes(row.scope) || typeof row.path !== 'string' ||
        !/^[a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)*$/.test(row.path) ||
        row.path.split('/').some(part=>part==='.'||part==='..') ||
        !/^[a-f0-9]{64}$/.test(row.sha256??'') || seen.has(key.toLowerCase()))
      throw new Error('Invalid frozen inventory entry');
    seen.add(key.toLowerCase());
  }
  const runtime=manifest.files.filter(row=>row.scope==='runtime');
  if (!runtime.length || !manifest.files.some(row=>row.scope==='source')) throw new Error('Incomplete frozen scopes');
  return {contentId:expectedContentId,checkerHash,runtime,contentManifestSha256};
}

export async function verifyServedRuntime(base, binding, fetchBytes) {
  const bytes=await fetchBytes(new URL('content-manifest.json',base),4*1024*1024);
  if(binding.contentManifestSha256!==undefined&&hash(bytes)!==binding.contentManifestSha256)
    throw new Error('Served detached content manifest changed');
  const manifest=JSON.parse(bytes);
  validateBinding(manifest,binding.contentId,binding.checkerHash,binding.contentManifestSha256);
  if (canonical(manifest.files.filter(row=>row.scope==='runtime'))!==canonical(binding.runtime))
    throw new Error('Served manifest differs from independently supplied freeze');
  for (const row of binding.runtime) {
    const bytes=await fetchBytes(new URL(row.path,base),128*1024*1024);
    if(hash(bytes)!==row.sha256)throw new Error(`Served frozen bytes changed: ${row.path}`);
  }
  return {contentId:binding.contentId,checkerHash:binding.checkerHash,verifiedRuntimeFiles:binding.runtime.length,
    ...(binding.contentManifestSha256===undefined?{}:{contentManifestSha256:binding.contentManifestSha256})};
}

export const captureRuntimePrerequisites = aoi => ['index.html','app.js','config.json',`data/${aoi}/tile.json`];

/** Observe actual response bodies before timing. Any new HTTP request during timing invalidates the sample. */
export function bindCaptureBrowser(page, base, binding) {
  const project=new URL(base);
  if(!project.pathname.endsWith('/')||binding.contentManifestSha256===undefined)
    throw new Error('Browser binding requires a project directory and detached content manifest hash');
  const expected=new Map(binding.runtime.map(row=>[row.path,row.sha256]));
  const inFlight=new Set(),checked=new Map(),violations=new Set(),reads=new Set();
  const detached={'content-manifest.json':binding.contentManifestSha256};
  let phase='preparing',duringTimingRequests=0;
  let lastRequest=performance.now();
  function pathOf(url){
    const actual=new URL(url);
    if(actual.origin!==project.origin||!actual.pathname.startsWith(project.pathname))return null;
    return actual.pathname.slice(project.pathname.length)||'index.html';
  }
  function requestStarted(request){
    const url=new URL(request.url());
    if(!['http:','https:'].includes(url.protocol))return;
    if(phase==='timing'){duringTimingRequests++;return;}
    if(phase!=='preparing')return;
    const path=pathOf(request.url());
    if(!expected.has(path)&&!Object.hasOwn(detached,path))violations.add('browser requested a file outside the frozen runtime');
    inFlight.add(request);
    lastRequest=performance.now();
  }
  function responseReceived(response){
    if(phase!=='preparing'||!inFlight.has(response.request()))return;
    const path=pathOf(response.url());
    const expectedHash=expected.get(path)??detached[path];
    const task=(async()=>{
      if(response.status()!==200||expectedHash===undefined||hash(await response.body())!==expectedHash){
        violations.add(`captured browser response differs from freeze: ${path??'outside project'}`);
      }else if(expected.has(path))checked.set(path,expectedHash);
    })().catch(()=>violations.add('captured browser response could not be decoded'));
    reads.add(task);
    void task.finally(()=>reads.delete(task));
  }
  function requestEnded(request){
    if(inFlight.delete(request)) lastRequest=performance.now();
  }
  page.on('request',requestStarted);
  page.on('response',responseReceived);
  page.on('requestfinished',requestEnded);
  page.on('requestfailed',requestEnded);
  return {
    async beginTiming(aoi){
      // Playwright's navigation idle milestone can already have fired when a
      // workload dispatch starts new requests. Wait on these live response sets.
      const deadline=performance.now()+15_000;
      while(!violations.size && performance.now()<deadline &&
        (inFlight.size || reads.size || performance.now()-lastRequest<500)) await wait(25);
      if(inFlight.size||reads.size||violations.size||performance.now()-lastRequest<500||
        captureRuntimePrerequisites(aoi).some(path=>!checked.has(path)))
        throw new Error(`Captured browser runtime evidence is incomplete: ${[...violations].join('; ')}`);
      phase='timing';
    },
    endTiming(){
      phase='finished';
      return {files:Object.fromEntries([...checked].sort(([a],[b])=>a.localeCompare(b))),duringTimingRequests};
    },
    dispose(){
      page.off('request',requestStarted);page.off('response',responseReceived);
      page.off('requestfinished',requestEnded);page.off('requestfailed',requestEnded);
    },
  };
}
