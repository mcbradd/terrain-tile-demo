import {projectAttemptRecord,projectVerifiedRecord} from '../release_status.js';
import {validateMedia} from '../../media/player.js';

const sha = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const commit = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
const deploymentPath = 'status/deployed.json';
const ids = ['contentId','releaseId','sourceCommit','candidateSha256'];
const verifiedKeys = [...ids,'verifiedAt'];
const mutablePaths = new Set([deploymentPath,'status/attempt.json','status/verified-release.json']);

const canonical = value => {
  if (Array.isArray(value)) return '['+value.map(canonical).join(',')+']';
  if (value && typeof value === 'object') return '{'+Object.keys(value).sort()
    .map(key => JSON.stringify(key)+':'+canonical(value[key])).join(',')+'}';
  return JSON.stringify(value);
};

async function digest(bytes) {
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256',bytes))]
    .map(n => n.toString(16).padStart(2,'0')).join('');
}

async function get(base,path,{signal,fetchImpl,mutable=false,maxBytes=4*1024*1024}) {
  const options = {signal:AbortSignal.any([signal,AbortSignal.timeout(6000)]),mode:'same-origin',redirect:'error'};
  if (mutable) options.cache = 'no-store';
  const response = await fetchImpl(new URL(path,base),options);
  if (!response.ok) throw new Error('Release status resource unavailable');
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (!bytes.length || bytes.length > maxBytes) throw new Error('Release resource has invalid size');
  return {bytes,text:new TextDecoder('utf-8',{fatal:true}).decode(bytes)};
}

const decode = packet => JSON.parse(packet.text);
const identity = value => sha(value?.contentId) && sha(value.releaseId) && commit(value.sourceCommit) && sha(value.candidateSha256);
const same = (left,right,fields=ids) => !!left && !!right && fields.every(key => left[key] === right[key]);
const compare = (left,right) => left < right ? -1 : left > right ? 1 : 0;

async function manifestIdentity(manifest,kind) {
  const field = kind+'_id';
  if (manifest?.schema !== 1 || manifest.kind !== kind || !sha(manifest[field]) ||
      !Array.isArray(manifest.files) || !Array.isArray(manifest.exclusions)) return null;
  const files = manifest.files;
  const scopes = kind === 'release' ? ['publication'] : ['runtime','source'];
  if (!scopes.every(scope => files.some(entry => entry?.scope === scope)) ||
      files.some(entry => !scopes.includes(entry?.scope) || Object.keys(entry).length !== 3 ||
      mutablePaths.has(entry.path?.toLowerCase?.()) ||
      typeof entry.path !== 'string' || !entry.path.split('/').every(part =>
        /^[A-Za-z0-9_.-]+$/.test(part) && part !== '.' && part !== '..') || !sha(entry.sha256))) return null;
  const sorted = [...files].sort((a,b) => compare(a.scope,b.scope) || compare(a.path,b.path));
  if (files.some((entry,index) => entry !== sorted[index]) ||
      new Set(files.map(entry => entry.scope+'\0'+entry.path)).size !== files.length) return null;
  const hash = await digest(new TextEncoder().encode(canonical({schema:1,kind,files})));
  return hash === manifest[field] ? hash : null;
}

export async function loadViewedRelease(base,options) {
  const [release,checksum,info,content] = await Promise.all([
    get(base,'release-manifest.json',options),get(base,'release-manifest.sha256',{...options,maxBytes:128}),
    get(base,'release-info.json',{...options,maxBytes:65536}),get(base,'content-manifest.json',options),
  ]);
  const releaseManifest = decode(release);
  const infoDoc = decode(info);
  const contentManifest = decode(content);
  const [releaseHash,infoHash,contentHash,releaseId,contentId] = await Promise.all([
    digest(release.bytes),digest(info.bytes),digest(content.bytes),manifestIdentity(releaseManifest,'release'),
    manifestIdentity(contentManifest,'content'),
  ]);
  const bound = new Map(releaseManifest.files?.map(row => [row.path,row.sha256]));
  if (!releaseId || !contentId || releaseHash !== checksum.text.trim() ||
      bound.get('release-info.json') !== infoHash || bound.get('content-manifest.json') !== contentHash ||
      infoDoc?.schema !== 1 || infoDoc.contentId !== contentId || !commit(infoDoc.sourceCommit) ||
      !Number.isSafeInteger(infoDoc.freezeRunId) || infoDoc.freezeRunId <= 0) return null;
  return {contentId,releaseId,sourceCommit:infoDoc.sourceCommit,evidenceSha256:bound.get('data/evidence.json'),
    captureSha256:bound.get('media/capture.json'),chaptersSha256:bound.get('media/chapters.json')};
}

async function loadBoundEvidence(base,viewed,options) {
  if (!sha(viewed?.evidenceSha256)) return null;
  const packet = await get(base,'data/evidence.json',options);
  if (await digest(packet.bytes) !== viewed.evidenceSha256) throw new Error('Evidence index differs from release inventory');
  const value = decode(packet);
  if (value?.schema !== 1 || !value.contexts || typeof value.contexts !== 'object' ||
      !Array.isArray(value.projectObservations)) throw new Error('Evidence index unavailable');
  return value;
}

function validDeployment(raw) {
  const {active,generation} = raw ?? {};
  return raw?.version === 1 && Number.isSafeInteger(generation) && generation > 0 &&
    identity(active) && (active.deploymentCommit === null || commit(active.deploymentCommit)) &&
    ['pending','restoring','verified'].includes(active.transition) &&
    Number.isSafeInteger(active.attemptSequence) && active.attemptSequence > 0;
}

function orderedDeployment(raw,known) {
  if (!validDeployment(raw)) return false;
  if (!known || !Number.isSafeInteger(known.generation)) return true;
  if (raw.generation !== known.generation) return raw.generation > known.generation;
  return same(raw.active,known,ids) && raw.active.attemptSequence === known.attemptSequence &&
    (!known.deploymentCommit || raw.active.deploymentCommit === known.deploymentCommit) &&
    (raw.active.transition === known.transition || raw.active.transition === 'verified');
}

export function projectDeployment(raw,viewed,currentVerified) {
  if (!viewed || !validDeployment(raw) || !same(raw.active,viewed,['contentId','releaseId','sourceCommit'])) return null;
  const {active,generation} = raw;
  if (active.transition === 'verified' && (!active.deploymentCommit ||
      !same(active,raw.verified) || !same(raw.verified,currentVerified,verifiedKeys))) return null;
  return {releaseId:active.releaseId,contentId:active.contentId,sourceCommit:active.sourceCommit,
    generation,state:active.transition};
}

export function createReleaseTransport(projectBase,{fetchImpl=globalThis.fetch,clock=Date.now,storage,sourceCommit} = {}) {
  const base = new URL(projectBase);
  if (!['http:','https:'].includes(base.protocol) || !base.pathname.endsWith('/') ||
      base.search || base.hash || base.username || base.password) throw new Error('Invalid release project directory');
  const cacheName = 'terrain-release-status:v2:'+base.origin+base.pathname+':';
  const memory = new Map();
  function read(key) {
    if (memory.has(key)) return memory.get(key);
    try {return JSON.parse((storage ?? globalThis.sessionStorage)?.getItem(cacheName+key) ?? 'null');}
    catch {return null;}
  }
  function write(key,value) {
    memory.set(key,value);
    try {(storage ?? globalThis.sessionStorage)?.setItem(cacheName+key,JSON.stringify(value));} catch {}
  }
  const optional = promise => promise.catch(() => null);

  // A document keeps the first validated immutable identity it reads.
  // Refreshing status can advance the global generation independently.
  let viewedPromise;
  let evidencePromise;
  const immutableOptions = {signal:new AbortController().signal,fetchImpl};
  function readViewed() {
    viewedPromise ??= optional(loadViewedRelease(base,immutableOptions)).then(viewed => {
      if (sourceCommit !== undefined && viewed?.sourceCommit !== sourceCommit) viewed = null;
      if (!viewed) viewedPromise = null;
      return viewed;
    });
    return viewedPromise;
  }

  async function readIndex(viewed,signal) {
    evidencePromise ??= loadBoundEvidence(base,viewed,immutableOptions).catch(error => {
      evidencePromise = null;
      throw error;
    });
    const index = await evidencePromise;
    signal.throwIfAborted();
    return index;
  }

  async function loadEvidence(context,{signal}) {
    const viewed = await readViewed();
    signal.throwIfAborted();
    if (!viewed) return null;
    const index = await readIndex(viewed,signal);
    if (!index) return null;
    const {aoi,profile} = context;
    const row = index.contexts[aoi]?.[profile];
    if (row?.schema !== 1 || row.aoi !== aoi || row.profile !== profile || row.contentId !== viewed.contentId ||
        !Array.isArray(row.observations)) return null;
    return {...row,projectObservations:index.projectObservations};
  }

  async function loadBlenderEvidence({signal}) {
    const viewed = await readViewed();
    signal.throwIfAborted();
    if (!viewed) return null;
    const index = await readIndex(viewed,signal);
    if (!index) return null;
    const contexts = Object.values(index.contexts).flatMap(profiles => Object.values(profiles));
    const observations = [...index.projectObservations,...contexts.flatMap(row => row?.observations ?? [])];
    const matches = observations.filter(item => item?.role === 'w05-blender' && item.applicability === 'current' &&
      sha(item.observationId) && item.record?.content_id === viewed.contentId && item.record.source_commit === viewed.sourceCommit &&
      item.record.kind === 'agent_visual_review' &&
      item.record.status === 'pass');
    if (matches.length !== 1 || !Array.isArray(matches[0].record.artifacts)) return null;
    const path = 'evidence/native/blender.json';
    const artifact = matches[0].record.artifacts.find(item => item.path === path && sha(item.sha256));
    if (!artifact) return null;
    const bytes = await get(base,path,{signal,fetchImpl});
    return await digest(bytes.bytes) === artifact.sha256 ? new URL(path,base).href : null;
  }

  async function loadBlenderRecording({signal}) {
    const viewed = await readViewed();
    signal.throwIfAborted();
    if (!sha(viewed?.captureSha256) || !sha(viewed?.chaptersSha256)) return null;
    const options = {signal,fetchImpl,maxBytes:65536};
    const [capture,chapters] = await Promise.all([
      get(base,'media/capture.json',options),get(base,'media/chapters.json',options),
    ]);
    if (await digest(capture.bytes) !== viewed.captureSha256 || await digest(chapters.bytes) !== viewed.chaptersSha256) return null;
    const captureRecord = decode(capture);
    if (captureRecord.files?.['media/chapters.json'] !== viewed.chaptersSha256) return null;
    const {chapters:entries} = validateMedia(captureRecord,decode(chapters),viewed.contentId);
    if (!entries.some(chapter => chapter.id === 'asset-workflow')) return null;
    const url = new URL('walkthrough/',base);
    url.searchParams.set('chapter','asset-workflow');
    return url.href;
  }

  async function loadRelease({signal}) {
    const options = {signal,fetchImpl};
    const status = path => optional(get(base,path,{...options,mutable:true,maxBytes:65536}).then(decode));
    const [viewed,rawDeployment,rawVerified,rawLatest] = await Promise.all([
      readViewed(),status(deploymentPath),status('status/verified-release.json'),status('status/attempt.json'),
    ]);
    signal.throwIfAborted();
    const nowMs = clock();
    const latest = projectAttemptRecord(rawLatest,nowMs);
    const cachedLatest = projectAttemptRecord(read('latest'),nowMs);
    const candidate = projectVerifiedRecord(rawVerified,nowMs);
    const remembered = projectVerifiedRecord(read('verified'),nowMs);
    const knownDeployment = read('deployment');
    const freshDeployment = orderedDeployment(rawDeployment,knownDeployment) ? rawDeployment : null;
    if (latest && (!cachedLatest || latest.sequence > cachedLatest.sequence)) write('latest',latest);
    if (freshDeployment) {
      const {transition,deploymentCommit,attemptSequence} = freshDeployment.active;
      write('deployment',{...Object.fromEntries(ids.map(key => [key,freshDeployment.active[key]])),
        generation:freshDeployment.generation,transition,deploymentCommit,attemptSequence});
    }
    // The deployment state settles which verified pointer may replace a cached
    // one, including a deliberate restore to an earlier release identity.
    const matchesSelectedProof = !!freshDeployment && same(freshDeployment.verified,candidate,
      verifiedKeys);
    const newerPointer = candidate && (!remembered || Date.parse(candidate.verifiedAt) > Date.parse(remembered.verifiedAt));
    const equalPointer = same(candidate,remembered,verifiedKeys);
    if (candidate && (matchesSelectedProof || newerPointer)) write('verified',candidate);
    const currentVerified = matchesSelectedProof || newerPointer || equalPointer ? candidate : null;
    return {
      viewed,nowMs,latest,cachedLatest,currentVerified,lastVerified:currentVerified ?? remembered,
      lastVerifiedCached:!currentVerified && !!remembered,
      deployment:projectDeployment(freshDeployment,viewed,currentVerified),
    };
  }
  return {loadRelease,loadEvidence,loadBlenderEvidence,loadBlenderRecording};
}
