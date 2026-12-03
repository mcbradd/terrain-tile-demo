// Read-only binding of a capture endpoint to an independently supplied frozen manifest.
import {createHash} from 'node:crypto';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const canonical = value => Array.isArray(value) ? `[${value.map(canonical).join(',')}]` :
  value && typeof value === 'object' ? `{${Object.keys(value).sort().map(key=>`${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}` : JSON.stringify(value);

export function validateBinding(manifest, expectedContentId, checkerHash) {
  if (![expectedContentId,checkerHash].every(value=>/^[a-f0-9]{64}$/.test(value??'')) ||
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
  return {contentId:expectedContentId,checkerHash,runtime};
}

export async function verifyServedRuntime(base, binding, fetchBytes) {
  const manifest=JSON.parse(await fetchBytes(new URL('content-manifest.json',base),4*1024*1024));
  validateBinding(manifest,binding.contentId,binding.checkerHash);
  if (canonical(manifest.files.filter(row=>row.scope==='runtime'))!==canonical(binding.runtime))
    throw new Error('Served manifest differs from independently supplied freeze');
  for (const row of binding.runtime) {
    const bytes=await fetchBytes(new URL(row.path,base),128*1024*1024);
    if(hash(bytes)!==row.sha256)throw new Error(`Served frozen bytes changed: ${row.path}`);
  }
  return {contentId:binding.contentId,checkerHash:binding.checkerHash,verifiedRuntimeFiles:binding.runtime.length};
}
