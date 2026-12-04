import assert from 'node:assert/strict';

const headings = ['Release you are viewing','Last verified release','Latest attempt'];
const labels = {pending:'Verification pending',verified:'Verified',restoring:'Restoration pending'};
const sameIdentity = (left,right) => left && right &&
  ['contentId','releaseId','sourceCommit','candidateSha256'].every(key => left[key] === right[key]);

export function validateLivePointers(deployment,verified,expected) {
  assert.ok(deployment?.version === 1 && deployment.generation === expected.deploymentGeneration);
  assert.ok(sameIdentity(deployment.active,expected));
  assert.equal(deployment.active.transition,expected.deploymentTransition);
  assert.equal(deployment.active.deploymentCommit,expected.deploymentCommit);
  assert.deepEqual(verified,deployment.verified);
  if (verified) assert.match(verified.verifiedAt,/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/);
  if (deployment.active.transition === 'verified') assert.ok(sameIdentity(verified,expected));
  if (deployment.active.transition === 'pending') {
    assert.deepEqual(verified,deployment.active.predecessor);
    assert.ok(!verified || !sameIdentity(verified,expected),'Pending release cannot be its own verified predecessor');
  }
  return {releaseId:expected.releaseId,contentId:expected.contentId,sourceCommit:expected.sourceCommit,
    deploymentGeneration:deployment.generation,deploymentCommit:deployment.active.deploymentCommit,
    deploymentTransition:deployment.active.transition,verifiedReleaseId:verified?.releaseId ?? null,
    verifiedAt:verified?.verifiedAt ?? null,rehearsalLeg:deployment.active.rehearsal?.leg ?? null,
    selectedPredecessorId:deployment.active.predecessor?.releaseId ?? null};
}

export async function readLivePointers(deploymentResponse,verifiedResponse,expected) {
  assert.equal(deploymentResponse.status(),200);
  const deployment = await deploymentResponse.json();
  const initialPending = deployment?.active?.transition === 'pending' &&
    deployment.active.predecessor === null && deployment.verified === null;
  if (verifiedResponse.status() === 404 && initialPending) {
    return validateLivePointers(deployment,null,expected);
  }
  assert.equal(verifiedResponse.status(),200);
  return validateLivePointers(deployment,await verifiedResponse.json(),expected);
}

// The exact artifact and generation are checked independently by the caller.
// Only the attempt endpoint is local-faulted. Deployment and verified pointers
// always reach the actual server.
export async function checkLiveStatus(page,base,expected,{exerciseAttempt=true}={}) {
  const attemptUrl = new URL('status/attempt.json',base).href;
  const deployUrl = new URL('status/deployed.json',base).href;
  const verifiedUrl = new URL('status/verified-release.json',base).href;
  const target = new URL('report/'+expected.aoi+'/',base);
  target.searchParams.set('profile','workstation');
  const fault = route => route.fulfill({status:503,body:'Controlled attempt-only availability check'});
  const responseAt = url => page.waitForResponse(response => response.url() === url,{timeout:15000});
  const rows = page.locator('.wb-evidence-release-row');
  const refresh = page.getByRole('button',{name:'Refresh release status',exact:true});
  let faultActive = false;
  async function readRows(observation) {
    for (let index=0;index<headings.length;index++)
      await rows.nth(index).getByRole('heading',{name:headings[index],exact:true}).waitFor();
    await rows.nth(0).getByText(labels[observation.deploymentTransition],{exact:true}).waitFor();
    await rows.nth(0).getByText('Deployment generation '+observation.deploymentGeneration,{exact:true}).waitFor();
    assert.equal(await rows.nth(0).locator('.wb-full-hash').textContent(),observation.releaseId);
    if (observation.verifiedReleaseId) {
      assert.equal(await rows.nth(1).locator('.wb-full-hash').textContent(),observation.verifiedReleaseId);
      assert.equal(await rows.nth(1).locator('time').textContent(),observation.verifiedAt);
    } else {
      await rows.nth(1).getByText('No verified release record',{exact:true}).waitFor();
    }
    assert.equal(await rows.nth(2).getByRole('link',{name:'Authoritative Actions record',exact:true}).getAttribute('href'),
      'https://github.com/mcbradd/terrain-tile-demo/actions');
    assert.equal(new URL(await page.getByRole('link',{name:'Full report',exact:true}).getAttribute('href')).origin,base.origin);
  }
  try {
    if (exerciseAttempt) {await page.route(attemptUrl,fault);faultActive=true;}
    const [deployment,verified] = await Promise.all([
      responseAt(deployUrl),responseAt(verifiedUrl),page.goto(target.href,{waitUntil:'domcontentloaded'}),
    ]);
    const observation = await readLivePointers(deployment,verified,expected);
    await readRows(observation);
    if (!exerciseAttempt) return {...observation,reportUrl:target.href,checkedAttemptOutage:false};

    await rows.nth(2).getByText('Latest attempt unavailable',{exact:true}).waitFor();
    assert.equal(await rows.nth(2).locator('time').count(),0);
    await page.unroute(attemptUrl,fault);faultActive=false;
    const [attempt] = await Promise.all([responseAt(attemptUrl),refresh.click()]);
    assert.equal(attempt.status(),200,'A real attempt record is necessary to exercise last-known state');
    const actual = await attempt.json();
    assert.ok(Number.isSafeInteger(actual.sequence) && actual.sequence >= 0);
    await rows.nth(2).getByText(actual.outcome.replaceAll('_',' '),{exact:true}).waitFor();
    assert.equal(await rows.nth(2).locator('time').textContent(),actual.capturedAt);
    assert.equal(await rows.nth(2).getByRole('link',{name:'Attempt run details',exact:true}).getAttribute('href'),actual.runUrl);

    await page.route(attemptUrl,fault);faultActive=true;
    const [depAfter,verifiedAfter] = await Promise.all([responseAt(deployUrl),responseAt(verifiedUrl),refresh.click()]);
    assert.deepEqual(await readLivePointers(depAfter,verifiedAfter,expected),observation);
    await readRows(observation);
    await rows.nth(2).getByText('Latest attempt unavailable · last known result',{exact:true}).waitFor();
    assert.equal(await rows.nth(2).locator('time').textContent(),actual.capturedAt);
    return {...observation,reportUrl:target.href,checkedAttemptOutage:true,fixture:'attempt endpoint HTTP 503 only',
      warmedAttempt:{sequence:actual.sequence,capturedAt:actual.capturedAt,runUrl:actual.runUrl},
      coldAttemptTimestamp:null,cachedAttemptTimestamp:actual.capturedAt};
  } finally {
    if (faultActive) await page.unroute(attemptUrl,fault);
  }
}
