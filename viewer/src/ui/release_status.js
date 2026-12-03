// W02/W12 presentation contract: viewed artifact, last verified, latest attempt.
// Inputs must come from the release transport's verified manifests/status endpoint.
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const commit = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
const ACTIONS = 'https://github.com/mcbradd/terrain-tile-demo/actions';
function timestamp(value) {
  if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value))return null;
  const time=Date.parse(value);
  if(!Number.isFinite(time)||new Date(time).toISOString()!==(value.includes('.')?value:value.replace('Z','.000Z')))return null;
  return time;
}
function identity(value) {
  return value && digest(value.contentId) && digest(value.releaseId) && commit(value.sourceCommit);
}
function pointer(value, now) {
  return identity(value) && timestamp(value.verifiedAt)!==null && timestamp(value.verifiedAt)<=now;
}
function attempt(value, now) {
  const statuses=['queued','running','succeeded','failed','skipped','canceled','infrastructure_error'];
  return value?.version===1 && Number.isSafeInteger(value.sequence) && value.sequence>=0 &&
    commit(value.sourceCommit) && (value.contentId===null||digest(value.contentId)) &&
    (value.releaseId===null||digest(value.releaseId)) && timestamp(value.capturedAt)!==null &&
    timestamp(value.capturedAt)<=now && statuses.includes(value.outcome) &&
    /^https:\/\/github\.com\/mcbradd\/terrain-tile-demo\/actions\/runs\/\d+$/.test(value.runUrl) &&
    Array.isArray(value.stages) && value.stages.length>0 &&
    Array.from(value.stages).every(stage=>stage && /^[a-z][a-z0-9_-]*$/.test(stage.name) && statuses.includes(stage.outcome)) &&
    new Set(value.stages.map(stage=>stage.name)).size===value.stages.length &&
    (value.outcome!=='succeeded'||value.stages.every(stage=>['succeeded','skipped'].includes(stage.outcome)));
}
const selectIdentity=value=>({contentId:value.contentId,releaseId:value.releaseId,sourceCommit:value.sourceCommit});
export function projectVerifiedRecord(value, now) {
  return pointer(value,now) && digest(value.candidateSha256)
    ? {...selectIdentity(value),verifiedAt:value.verifiedAt,candidateSha256:value.candidateSha256} : null;
}

export function projectAttemptRecord(value,now) {
  if (!attempt(value,now)) return null;
  return {version:1,...selectIdentity(value),sequence:value.sequence,outcome:value.outcome,capturedAt:value.capturedAt,
    runUrl:value.runUrl,stages:value.stages.map(({name,outcome})=>({name,outcome}))};
}

function publicAttempt(value, state, now) {
  // Explicit projection excludes raw logs, arbitrary server text and embedded markup.
  return {...projectAttemptRecord(value,now),
    state,ageMs:now-timestamp(value.capturedAt)};
}
export function releaseStatus({viewed=null,lastVerified=null,lastVerifiedCached=false,
  currentVerified=lastVerifiedCached ? null : lastVerified,latest=null,cachedLatest=null,nowMs}) {
  if((viewed !== null && !identity(viewed)) || !Number.isFinite(nowMs)) {
    throw new Error('Invalid viewed release identity or observation clock');
  }
  const verified=pointer(lastVerified,nowMs)?{...selectIdentity(lastVerified),verifiedAt:lastVerified.verifiedAt,
    cached:lastVerifiedCached}:null;
  const viewedState=viewed && pointer(currentVerified,nowMs) &&
    ['contentId','releaseId','sourceCommit'].every(key=>viewed[key]===currentVerified[key]) ? 'verified':'unverified';
  let candidate=attempt(latest,nowMs)?latest:null;
  const cached=attempt(cachedLatest,nowMs)?cachedLatest:null;
  let state='current';
  if(cached && (!candidate || candidate.sequence<cached.sequence)) {candidate=cached;state='cached_stale';}
  else if(candidate && cached && candidate.sequence===cached.sequence &&
      JSON.stringify(publicAttempt(candidate,'',nowMs))!==JSON.stringify(publicAttempt(cached,'',nowMs))) {
    candidate=null;state='ambiguous';
  }
  return {viewed:viewed ? {...selectIdentity(viewed),state:viewedState} : null,lastVerified:verified,
    latestAttempt:candidate?publicAttempt(candidate,state,nowMs):{state:state==='ambiguous'?'ambiguous':'unavailable',runUrl:ACTIONS},
    actionsUrl:ACTIONS};
}
