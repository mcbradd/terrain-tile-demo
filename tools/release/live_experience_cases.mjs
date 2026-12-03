import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {parseArgs} from 'node:util';
import {checkRecovery} from '../../tests/production_recovery_check.mjs';
import {AOIS,PROFILES} from '../capture/performance/workloads.mjs';
import {inspectCandidate,projectBase,sha256} from './experience_identity.mjs';
import {liveSelection,PAGES_BASE} from './live_experience_identity.mjs';
import {checkLiveStatus} from './live_status_check.mjs';
import {launchStableBrowser} from './stable_browser.mjs';
import {observeFit,observeUiTiming} from './ui_timing_check.mjs';

const {values} = parseArgs({options:{candidate:{type:'string'},'base-url':{type:'string'},'manifest-sha256':{type:'string'},
  'release-id':{type:'string'},'candidate-sha256':{type:'string'},browser:{type:'string'},version:{type:'string'},
  generation:{type:'string'},transition:{type:'string'},case:{type:'string'},'manifest-of-cases-sha256':{type:'string'},
  out:{type:'string'},fixture:{type:'boolean'}}});
const base = projectBase(values['base-url']);
assert.ok(values.fixture ? ['localhost','127.0.0.1'].includes(base.hostname) : base.href === PAGES_BASE,
  'Use the public Pages origin for live observations');
assert.match(values['manifest-of-cases-sha256'],/^[0-9a-f]{64}$/);
const identity = await inspectCandidate(values.candidate,base,{
  expectedManifestSha:values['manifest-sha256'],requiredRuntime:['index.html','app.js','library/index.html','report/index.html'],
});
const expected = {releaseId:values['release-id'],generation:Number(values.generation),transition:values.transition};
const selection = await liveSelection(identity,base,expected);
assert.equal(selection.candidateSha256,values['candidate-sha256']);
const binding = {contentId:identity.contentId,sourceCommit:identity.sourceCommit,
  contentManifestSha256:identity.manifestSha,...selection};

async function routes(page) {
  const caps = identity.config.contexts;
  assert.deepEqual(Object.keys(caps).sort(),[...AOIS].sort());
  const checks = [];
  for (const aoi of AOIS) {
    assert.deepEqual([...caps[aoi]].sort(),[...PROFILES].sort());
    for (const profile of PROFILES) {
      const path = `report/${aoi}/`;
      const url = new URL(path,base);
      url.searchParams.set('profile',profile);
      const viewed = await page.goto(url.href,{waitUntil:'domcontentloaded'});
      assert.equal(viewed.status(),200);
      const digest = sha256(await viewed.body());
      assert.equal(digest,sha256(await identity.runtime(path+'index.html')));
      await page.getByRole('heading',{name:'Evidence',exact:true}).waitFor();
      await page.waitForFunction(({aoi,profile})=>{
        const state = window.tilepipe?.workbench?.getState().renderedContext;
        return state?.aoi === aoi && state.contentProfile === profile && state.coverage === 'settled';
      },{aoi,profile},{timeout:25000});
      assert.equal(await page.locator('.wb-evidence-release-row').first().locator('.wb-full-hash').textContent(),binding.releaseId);
      const report = new URL(await page.getByRole('link',{name:'Full report',exact:true}).getAttribute('href'),base);
      assert.equal(report.origin,base.origin);
      assert.equal(report.pathname,new URL(identity.config.reports[aoi],base).pathname);
      for (const [key,value] of Object.entries({aoi,profile})) assert.equal(report.searchParams.get(key),value);
      checks.push({path:url.pathname,aoi,profile,sha256:digest});
    }
  }
  await page.getByRole('button',{name:'Assets',exact:true}).click();
  await page.getByRole('heading',{name:'Assets',exact:true}).waitFor();
  const assets = await page.reload({waitUntil:'domcontentloaded'});
  assert.equal(sha256(await assets.body()),sha256(await identity.runtime('library/index.html')));
  return {contexts:checks,assets:assets.url(),releaseId:binding.releaseId};
}

const phase = values.fixture ? 'loopback-fixture' : 'live';
const browser = await launchStableBrowser(values.browser,{software:true});
const elapsed = performance.now();
let result;
const errors = [];
try {
  assert.equal(browser.version(),values.version);
  if (values.case === 'recovery') {
    result = await checkRecovery(browser,base);
  } else {
    const context = await browser.newContext({viewport:{width:1440,height:900},reducedMotion:'reduce'});
    const page = await context.newPage();
    page.on('pageerror',error=>errors.push(error.message));
    page.on('request',request=>{
      const url = new URL(request.url());
      if (url.protocol === 'data:') return;
      if (url.origin !== base.origin || (url.protocol !== 'blob:' && !url.pathname.startsWith(base.pathname)))
        errors.push('Public browser case made an out-of-project request');
    });
    if (values.case === 'S01') result = {S01:await routes(page)};
    else if (values.case === 'S02') result = {S02:await checkLiveStatus(page,base,{...binding,aoi:identity.config.aoi})};
    else if (values.case === 'timing') result = {timing:await observeUiTiming(page,base),fit:await observeFit(browser,values.browser,base)};
    else throw new Error('Unknown live case');
    await context.close();
  }
  assert.deepEqual(await liveSelection(identity,base,expected),selection);
  assert.deepEqual(errors,[]);
} finally {
  await browser.close();
}
const status = result.timing?.status ?? 'pass';
await writeFile(values.out,JSON.stringify({schema:1,phase,status,...binding,browser:values.browser,browserVersion:values.version,
  expectedManifestSha256:values['manifest-of-cases-sha256'],case:values.case,elapsedMs:Math.round(performance.now()-elapsed),
  result},null,2)+'\n',{flag:'wx'});
process.exitCode = status === 'pass' ? 0 : 1;
