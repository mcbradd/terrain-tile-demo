import assert from 'node:assert/strict';
import {readFile,realpath,writeFile} from 'node:fs/promises';
import {dirname,isAbsolute,relative,resolve,sep} from 'node:path';
import {parseArgs} from 'node:util';
import {checkRecovery} from '../../tests/production_recovery_check.mjs';
import {AOIS,PROFILES} from '../capture/performance/workloads.mjs';
import {digest,inspectCandidate,projectBase,sha256} from './experience_identity.mjs';
import {launchStableBrowser,STABLE_BROWSERS} from './stable_browser.mjs';
import {observeFit,observeUiTiming} from './ui_timing_check.mjs';

const {values} = parseArgs({options:{candidate:{type:'string'},'base-url':{type:'string'},'manifest-sha256':{type:'string'},
  'release-id':{type:'string'},'browser-versions':{type:'string'},out:{type:'string'}}});
const base = projectBase(values['base-url']);
assert.ok(digest(values['manifest-sha256']) && digest(values['release-id']));
const identity = await inspectCandidate(values.candidate,base,{expectedManifestSha:values['manifest-sha256'],
  requiredRuntime:['index.html','app.js','library/index.html','report/index.html','unity/index.html','walkthrough/index.html']});
const output = resolve(values.out);
const parent = await realpath(dirname(output));
const rel = relative(identity.root,parent);
assert.ok(rel && (isAbsolute(rel) || rel === '..' || rel.startsWith('..'+sep)),'Write smoke evidence outside the candidate');
const sealed = await identity.served('release-manifest.json');
const sealHash = sha256(sealed);
assert.equal((await identity.served('release-manifest.sha256')).toString().trim(),sealHash);
assert.equal(JSON.parse(sealed).release_id,values['release-id']);
const versions = JSON.parse(await readFile(values['browser-versions'],'utf-8'));
assert.deepEqual(Object.keys(versions).sort(),[...STABLE_BROWSERS].sort());
const browserResults = [];

async function exactReport(page,aoi,profile) {
  const path = 'report/'+aoi+'/';
  const url = new URL(path,base);
  url.searchParams.set('profile',profile);
  const response = await page.goto(url.href);
  assert.equal(response.status(),200);
  assert.equal(sha256(await response.body()),sha256(await identity.runtime(path+'index.html')));
  await page.getByRole('heading',{name:'Evidence',exact:true}).waitFor();
  await page.waitForFunction(({aoi,profile}) => {
    const rendered = window.tilepipe?.workbench?.getState().renderedContext;
    return rendered?.aoi === aoi && rendered.contentProfile === profile && rendered.coverage === 'settled';
  },{aoi,profile},{timeout:30000});
  const rows = page.locator('.wb-evidence-release-row');
  const viewed = rows.nth(0).locator('.wb-full-hash');
  await viewed.waitFor({state:'attached'});
  assert.equal(await viewed.textContent(),values['release-id']);
  const report = new URL(await page.getByRole('link',{name:'Full report',exact:true}).getAttribute('href'));
  assert.equal(report.pathname,new URL(identity.config.reports[aoi],base).pathname);
  assert.equal(report.searchParams.get('profile'),profile);
  assert.equal(report.searchParams.get('aoi'),aoi);
  return {aoi,profile,path,viewed_release_id:values['release-id']};
}

async function releaseRoutes(page) {
  const checks = [];
  assert.deepEqual(Object.keys(identity.config.contexts).sort(),[...AOIS].sort());
  for (const aoi of AOIS) {
    assert.deepEqual([...identity.config.contexts[aoi]].sort(),[...PROFILES].sort());
    for (const profile of PROFILES) checks.push(await exactReport(page,aoi,profile));
  }
  const chosen = checks.at(-1);
  const nav = page.getByRole('navigation',{name:'Workbench'});
  await nav.getByRole('button',{name:'Assets',exact:true}).click();
  await page.getByRole('heading',{name:'Assets',exact:true}).waitFor();
  assert.equal(new URL(page.url()).pathname,new URL('library/',base).pathname);
  const result = await page.reload();
  assert.equal(sha256(await result.body()),sha256(await identity.runtime('library/index.html')));
  await page.getByRole('button',{name:/Inspect.*generator/i}).waitFor();
  await nav.getByRole('button',{name:'Scene',exact:true}).click();
  await nav.getByRole('button',{name:'Evidence',exact:true}).click();
  await page.getByRole('heading',{name:'Evidence',exact:true}).waitFor();
  assert.equal(new URL(page.url()).searchParams.get('aoi'),chosen.aoi);
  assert.equal(new URL(page.url()).searchParams.get('profile'),chosen.profile);
  const rows = page.locator('.wb-evidence-release-row');
  assert.equal(await rows.nth(0).locator('.wb-full-hash').textContent(),values['release-id']);
  for (const [label,path] of [['Unity companion','unity/'],['Walkthrough and transcript','walkthrough/']]) {
    const control = page.getByRole('link',{name:new RegExp('^'+label)});
    const target = new URL(await control.getAttribute('href'));
    assert.equal(target.origin,base.origin);
    assert.equal(target.pathname,new URL(path,base).pathname);
    assert.equal(target.searchParams.get('aoi'),chosen.aoi);
    assert.equal(target.searchParams.get('profile'),chosen.profile);
    const direct = await page.request.get(target.href,{maxRedirects:0});
    assert.equal(direct.status(),200);
    assert.equal(sha256(await direct.body()),sha256(await identity.runtime(path+'index.html')));
    await direct.dispose();
  }
  return {contexts:checks,linked_assets:true,linked_evidence:true,linked_companion_and_media:true};
}

async function candidateStatus(page) {
  const oldDate = '2025-11-01T00:00:00Z';
  const nextDate = '2025-11-02T00:00:00Z';
  const earlier = {contentId:'a'.repeat(64),releaseId:'b'.repeat(64),sourceCommit:'c'.repeat(40),
    candidateSha256:'d'.repeat(64),verifiedAt:oldDate};
  const sameCandidate = {contentId:identity.contentId,releaseId:values['release-id'],sourceCommit:identity.sourceCommit,
    candidateSha256:'e'.repeat(64)};
  const confirmed = {...sameCandidate,verifiedAt:nextDate};
  const event = {...sameCandidate,version:1,sequence:2049,capturedAt:nextDate,outcome:'failed',
    stages:[{name:'verify',outcome:'failed'}],runUrl:'https://github.com/mcbradd/terrain-tile-demo/actions/runs/927416002'};
  const state = (generation,active,transition,verified) => ({version:1,generation,
    active:{...active,transition,attemptSequence:2049,deploymentCommit:'f'.repeat(40)},verified});
  let deployment = state(2,sameCandidate,'pending',earlier);
  let verified = earlier;
  let attempt = null;
  await page.route(new URL('status/',base).href+'**',route => {
    const path = new URL(route.request().url()).pathname.split('/').at(-1);
    const payload = {'deployed.json':deployment,'verified-release.json':verified,'attempt.json':attempt}[path];
    return payload ? route.fulfill({json:payload}) : route.fulfill({status:503});
  });
  try {
    await exactReport(page,identity.config.aoi,'workstation');
    const rows = page.locator('.wb-evidence-release-row');
    await page.getByText('Verification pending',{exact:true}).waitFor();
    assert.equal(await rows.nth(1).locator('.wb-full-hash').textContent(),earlier.releaseId);
    await page.getByText('Latest attempt unavailable',{exact:true}).waitFor();
    const refresh = page.getByRole('button',{name:'Refresh release status',exact:true});
    attempt = event;
    await refresh.click();
    await rows.nth(2).getByText('failed',{exact:true}).waitFor();
    attempt = null;
    await refresh.click();
    await page.getByText('Latest attempt unavailable · last known result',{exact:true}).waitFor();
    assert.equal(await rows.nth(2).locator('time').textContent(),nextDate);
    verified = confirmed;
    deployment = state(2,sameCandidate,'verified',confirmed);
    await refresh.click();
    await rows.nth(0).getByText('Verified',{exact:true}).waitFor();
    verified = earlier;
    deployment = state(3,earlier,'restoring',earlier);
    await refresh.click();
    await page.getByText('Current release verification unavailable',{exact:true}).waitFor();
    assert.equal(await rows.nth(0).locator('.wb-full-hash').textContent(),sameCandidate.releaseId);
    assert.equal(await rows.nth(0).getByText('Verified',{exact:true}).count(),0);
    return {fixture:'mutable status response injection on sealed candidate bytes',actual_viewed_id:sameCandidate.releaseId,
      pending:true,verified:true,cached_attempt:true,predecessor_separate:true,mismatch_unavailable:true};
  } finally {
    await page.unroute(new URL('status/',base).href+'**');
  }
}

for (const name of STABLE_BROWSERS) {
  const warp = process.platform === 'win32' && process.env.GITHUB_ACTIONS === 'true' && name !== 'firefox';
  const browser = await launchStableBrowser(name,{software:true,warp});
  try {
    const version = browser.version();
    assert.equal(version,versions[name]);
    if (warp) {
      const probe = await browser.newPage();
      try {
        const observed = await probe.evaluate(() => {
          const canvas = document.createElement('canvas');
          canvas.width = canvas.height = 1;
          const gl = canvas.getContext('webgl2');
          const debug = gl?.getExtension('WEBGL_debug_renderer_info');
          if (!debug) return null;
          gl.clearColor(17 / 255, 34 / 255, 51 / 255, 1);
          gl.clear(gl.COLOR_BUFFER_BIT);
          const pixel = new Uint8Array(4);
          gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
          return {renderer:gl.getParameter(debug.UNMASKED_RENDERER_WEBGL),pixel:[...pixel]};
        });
        assert.match(observed?.renderer ?? '',/Microsoft Basic Render Driver.*D3D11/i);
        assert.deepEqual(observed.pixel,[17,34,51,255]);
        console.log(name+' software renderer: '+observed.renderer);
      } finally {await probe.close();}
    }
    const context = await browser.newContext({viewport:{width:1440,height:900},reducedMotion:'reduce'});
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror',error => errors.push(error.message));
    page.on('request',request => {
      const url = new URL(request.url());
      if (url.protocol === 'data:') return;
      if (url.origin !== base.origin || (url.protocol !== 'blob:' && !url.pathname.startsWith(base.pathname))) {
        errors.push('Request outside project base');
      }
    });
    const S01 = await releaseRoutes(page);
    const S02 = await candidateStatus(page);
    assert.deepEqual(errors,[]);
    await context.close();
    const recovery = await checkRecovery(browser,base);
    const timingPage = await browser.newPage({viewport:{width:1440,height:900},reducedMotion:'reduce'});
    const timing = await observeUiTiming(timingPage,base);
    await timingPage.close();
    browserResults.push({name,version,S01,S02,...recovery,timing,fit:await observeFit(browser,name,base)});
    console.log(name+' '+version+' Candidate R01/R02/S01/S02 PASS');
  } finally {
    await browser.close();
  }
}
assert.equal(sha256(await identity.served('release-manifest.json')),sealHash);
await writeFile(output,JSON.stringify({schema:1,status:'pass',phase:'candidate',source_sha:identity.sourceCommit,
  content_id:identity.contentId,content_manifest_sha256:identity.manifestSha,release_id:values['release-id'],
  release_manifest_sha256:sealHash,browsers:browserResults},null,2)+'\n',{flag:'wx'});
