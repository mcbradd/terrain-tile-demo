import assert from 'node:assert/strict';
import {digest,sha256} from './experience_identity.mjs';

export const PAGES_BASE = 'https://mcbradd.github.io/terrain-tile-demo/';

async function projectResponse(base,name) {
  const response = await fetch(new URL(name,base),{cache:'no-store',redirect:'error',signal:AbortSignal.timeout(15000)});
  assert.equal(response.status,200,'Unavailable live artifact '+name);
  return response;
}

export async function liveSelection(identity,base,{releaseId,generation,transition}) {
  assert.ok(digest(releaseId) && Number.isSafeInteger(generation) && generation > 0);
  assert.ok(['pending','restoring','verified'].includes(transition));
  const bytes = await identity.served('release-manifest.json');
  const releaseSha = sha256(bytes);
  assert.equal((await identity.served('release-manifest.sha256')).toString().trim(),releaseSha);
  assert.equal(JSON.parse(bytes).release_id,releaseId);
  const deployment = await (await projectResponse(base,'status/deployed.json')).json();
  assert.equal(deployment.version,1);
  assert.equal(deployment.generation,generation);
  assert.equal(deployment.active?.transition,transition);
  assert.equal(deployment.active.releaseId,releaseId);
  assert.equal(deployment.active.contentId,identity.contentId);
  assert.equal(deployment.active.sourceCommit,identity.sourceCommit);
  assert.match(deployment.active.deploymentCommit,/^[0-9a-f]{40}$/);
  assert.ok(digest(deployment.active.candidateSha256));
  return {releaseId,releaseManifestSha256:releaseSha,deploymentGeneration:generation,deploymentTransition:transition,
    deploymentCommit:deployment.active.deploymentCommit,candidateSha256:deployment.active.candidateSha256};
}
