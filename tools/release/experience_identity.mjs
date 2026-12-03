import {createHash} from 'node:crypto';
import {readFile,realpath} from 'node:fs/promises';
import {join,sep} from 'node:path';

export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
export const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const sha = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);

export function projectBase(address) {
  const base = new URL(address);
  if (!['http:','https:'].includes(base.protocol) || base.pathname !== '/terrain-tile-demo/' ||
      base.search || base.hash || base.username || base.password) throw new Error('Expected the Pages project directory URL');
  return base;
}

export async function inspectCandidate(directory,base,{expectedManifestSha,expectedSourceCommit,requiredRuntime=[]}={}) {
  const root = await realpath(directory);
  const read = async path => {
    const local = await realpath(join(root,...path.split('/')));
    if (!local.startsWith(root+sep)) throw new Error('Candidate entry escapes candidate directory: '+path);
    return readFile(local);
  };
  const served = async path => {
    const response = await fetch(new URL(path,base),{redirect:'error',signal:AbortSignal.timeout(20000)});
    if (!response.ok) throw new Error('Candidate HTTP resource unavailable: '+path);
    const bytes = Buffer.from(await response.arrayBuffer());
    if (!bytes.equals(await read(path))) throw new Error('Served bytes differ from assembled candidate: '+path);
    return bytes;
  };
  const parse = async path => JSON.parse((await served(path)).toString('utf-8'));
  const manifestBytes = await served('content-manifest.json');
  const manifestSha = sha256(manifestBytes);
  const declared = (await served('content-manifest.sha256')).toString('ascii').trim();
  if (manifestSha !== declared || (expectedManifestSha !== undefined && manifestSha !== expectedManifestSha)) {
    throw new Error('Candidate content manifest digest differs');
  }
  const manifest = JSON.parse(manifestBytes.toString('utf-8'));
  if (manifest?.schema !== 1 || manifest.kind !== 'content' || !Array.isArray(manifest.files) || !digest(manifest.content_id)) {
    throw new Error('Malformed frozen candidate manifest');
  }
  const files = new Map();
  for (const row of manifest.files) {
    if (!['runtime','source'].includes(row?.scope) || typeof row.path !== 'string' ||
        !row.path.split('/').every(part => /^[A-Za-z0-9_.-]+$/.test(part) && part !== '.' && part !== '..') ||
        !digest(row.sha256) || files.has(row.scope+'/'+row.path)) throw new Error('Invalid frozen inventory entry');
    files.set(row.scope+'/'+row.path,row.sha256);
  }
  const rows = [...files].sort(([a],[b])=>a < b ? -1 : a > b ? 1 : 0).map(([key,sha256])=>{
    const split = key.indexOf('/');
    return {path:key.slice(split+1),scope:key.slice(0,split),sha256};
  });
  if (sha256(JSON.stringify({files:rows,kind:'content',schema:1})) !== manifest.content_id) throw new Error('Frozen content ID differs');

  const config = await parse('config.json');
  const sourceCommit = config?.sourceCommit;
  if (!sha(sourceCommit)) throw new Error('Frozen config source identity unavailable');
  if (expectedSourceCommit !== undefined) {
    if (sourceCommit !== expectedSourceCommit) throw new Error('Frozen config and authenticated source commit differ');
  } else {
    const info = await parse('release-info.json');
    if (info?.schema !== 1 || info.contentId !== manifest.content_id || info.sourceCommit !== sourceCommit ||
        !Number.isSafeInteger(info.freezeRunId) || info.freezeRunId <= 0) throw new Error('Candidate source and runtime identity differ');
  }
  const runtime = async path => {
    const bytes = await served(path);
    if (sha256(bytes) !== files.get('runtime/'+path)) throw new Error('Unbound frozen runtime entry '+path);
    return bytes;
  };
  await Promise.all([...new Set(['config.json',...requiredRuntime])].map(runtime));
  return {root,read,served,runtime,config,contentId:manifest.content_id,manifestSha,sourceCommit};
}
