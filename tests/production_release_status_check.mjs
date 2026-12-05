import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {launchBrowser} from './verification_browser.mjs';

const base = new URL(process.argv[2] ?? 'http://127.0.0.1:8293/');
const config = await fetch(new URL('config.json',base)).then(response => response.json());
const aoi = Object.keys(config.aois).find(value => value !== config.aoi);
assert.ok(aoi,'Fixture exercises a nondefault AOI');
const profile = 'mobile_ar';
const entry = new URL('report/'+aoi+'/?profile='+profile,base);
const before = '2025-11-01T12:00:00Z';
const after = '2025-11-02T12:00:00Z';
const restoredAt = '2025-11-03T12:00:00Z';
const sha = input => createHash('sha256').update(input).digest('hex');
const canonical = value => Array.isArray(value) ? '['+value.map(canonical).join(',')+']' :
  value && typeof value === 'object' ? '{'+Object.keys(value).sort()
    .map(key => JSON.stringify(key)+':'+canonical(value[key])).join(',')+'}' : JSON.stringify(value);
const manifest = (kind,files) => ({schema:1,kind,files,exclusions:[],
  [kind+'_id']:sha(canonical({schema:1,kind,files}))});

const example = JSON.parse(await readFile(new URL('./fixtures/evidence/v1/contract.json',import.meta.url)));
const {record} = example.observations[0];
function release(label) {
  const sourceCommit = label.repeat(40);
  const content = manifest('content',[
    {scope:'runtime',path:'app.js',sha256:sha(label+'app')},
    {scope:'source',path:'source.py',sha256:sha(label+'source')},
  ]);
  const contentId = content.content_id;
  const info = {schema:1,contentId,sourceCommit,freezeRunId:2};
  const artifact = 'evidence/observations/fixture.json';
  const blenderPath = 'evidence/native/blender.json';
  const blenderReceipt = JSON.stringify({schema:1,kind:'candidate-blender-ui',scope:'Synthetic UI test receipt'});
  const item = {
    label:'Fixture context measurement',applicability:'current',path:artifact,observationId:sha(label+'scene'),
    record:{...record,aoi,profile,content_id:contentId},
  };
  const index = {schema:1,contexts:{[aoi]:{[profile]:{schema:1,aoi,profile,contentId,observations:[item]}}},
    projectObservations:[{
      ...item,label:'Fixture build verification',observationId:sha(label+'build'),
      record:{...record,aoi:'project',profile:'all',content_id:contentId,kind:'deterministic_check'},
    },{
      ...item,label:'Fixture Blender validation',path:blenderPath,role:'w05-blender',observationId:sha(label+'blender'),
      record:{...record,aoi:'project',profile:'all',content_id:contentId,kind:'agent_visual_review',
        artifacts:[{path:blenderPath,sha256:sha(blenderReceipt)}]},
    }]};
  const bytes = {'content-manifest.json':JSON.stringify(content),
    'data/evidence.json':JSON.stringify(index),[blenderPath]:blenderReceipt,'release-info.json':JSON.stringify(info)};
  const sealed = manifest('release',Object.entries(bytes).map(([path,body]) => ({scope:'publication',path,sha256:sha(body)})));
  bytes['release-manifest.json'] = JSON.stringify(sealed);
  bytes['release-manifest.sha256'] = sha(bytes['release-manifest.json'])+'\n';
  return {bytes,identity:{sourceCommit,contentId,releaseId:sealed.release_id,candidateSha256:sha(label+'candidate')}};
}
const a = release('a');
const b = release('b');
const verifiedA = {...a.identity,verifiedAt:before};
const verifiedB = {...b.identity,verifiedAt:after};
const attemptB = {...b.identity,version:1,sequence:2400,capturedAt:after,outcome:'failed',
  stages:[{name:'verify',outcome:'failed'}],runUrl:'https://github.com/mcbradd/terrain-tile-demo/actions/runs/4321'};
const state = (generation,selected,transition,verified) => ({version:1,generation,
  active:{...selected.identity,transition,attemptSequence:2400,deploymentCommit:'c'.repeat(40)},verified});

let served = b;
let authority = state(2,b,'pending',verifiedA);
let lastVerified = verifiedA;
let latest = null;
let badChecksum = false;
let badIndex = false;
let wrongSource = false;
const browser = await launchBrowser(process.env.EXPERIENCE_BROWSER ?? 'chromium',{software:true});
if (!browser) throw new Error('Required Chromium browser unavailable');
try {
  const page = await browser.newPage({viewport:{width:1440,height:900}});
  const errors = [];
  page.on('pageerror',error => errors.push(error.message));
  await page.route(url => url.origin === base.origin && url.pathname.startsWith(base.pathname),async route => {
    const path = new URL(route.request().url()).pathname.slice(base.pathname.length);
    if (path === 'config.json') return route.fulfill({json:{...config,portfolio:false,evidence:true,
      sourceCommit:wrongSource ? b.identity.sourceCommit : served.identity.sourceCommit}});
    const status = {'status/deployed.json':authority,'status/verified-release.json':lastVerified,'status/attempt.json':latest};
    if (Object.hasOwn(status,path)) return status[path] ? route.fulfill({json:status[path]}) : route.fulfill({status:503});
    if (!Object.hasOwn(served.bytes,path)) return route.continue();
    const body = badChecksum && path === 'release-manifest.sha256' ? '0'.repeat(64) :
      badIndex && path === 'data/evidence.json' ? '{}' : served.bytes[path];
    return route.fulfill({body,contentType:path.endsWith('.json') ? 'application/json' : 'text/plain'});
  });

  await page.goto(entry.href,{waitUntil:'domcontentloaded'});
  async function settledContext() {
    await page.waitForFunction(({aoi,profile}) => {
      const state = window.tilepipe?.workbench?.getState();
      return state?.contextRequest.status === 'ready' && state.renderedContext?.coverage === 'settled' &&
        state.renderedContext.aoi === aoi && state.renderedContext.contentProfile === profile &&
        state.renderedContext.generation === state.contextRequest.generation;
    },{aoi,profile});
  }
  await page.getByRole('heading',{name:'Evidence',exact:true}).waitFor();
  await settledContext();
  await page.getByText(aoi+' · '+profile,{exact:true}).waitFor();
  await page.getByText('Verification pending',{exact:true}).waitFor();
  const rows = page.locator('.wb-evidence-release-row');
  assert.equal(await rows.nth(0).locator('.wb-full-hash').textContent(),b.identity.releaseId);
  assert.equal(await rows.nth(1).locator('.wb-full-hash').textContent(),a.identity.releaseId);
  assert.equal(await rows.nth(1).locator('time').textContent(),before);
  assert.equal(await rows.nth(2).locator('time').count(),0);
  await page.getByText('Latest attempt unavailable',{exact:true}).waitFor();
  await page.getByRole('heading',{name:'Project-wide evidence',exact:true}).waitFor();
  const projectScope = page.getByText('project · all',{exact:true});
  await projectScope.first().waitFor();
  assert.equal(await projectScope.count(),2);
  await page.getByRole('heading',{name:'Fixture context measurement',exact:true}).waitFor();
  assert.equal(await page.getByRole('link',{name:'Full report',exact:true}).getAttribute('href'),
    new URL(config.reports[aoi]+'?aoi='+aoi+'&profile='+profile,base).href);

  const refresh = page.getByRole('button',{name:'Refresh release status'});
  async function reloadStatus() {
    await refresh.click();
    await page.waitForFunction(() => document.activeElement?.getAttribute('aria-busy') !== 'true');
    assert.equal(await refresh.evaluate(node => document.activeElement === node),true);
  }

  latest = attemptB;
  await reloadStatus();
  await page.getByText('failed',{exact:true}).waitFor();
  assert.equal(await rows.nth(2).locator('time').textContent(),after);
  assert.equal(await page.getByRole('link',{name:'Attempt run details'}).getAttribute('href'),attemptB.runUrl);
  latest = null;
  // Canonical query URLs are written only after the requested surface settles.
  // Before then Back may correctly restore the original AOI-in-path entry.
  await settledContext();
  await page.getByRole('button',{name:'Scene',exact:true}).click();
  await page.goBack({waitUntil:'domcontentloaded'});
  await settledContext();
  await page.getByText('Latest attempt unavailable · last known result',{exact:true}).waitFor();
  await page.getByText('Last known outcome: failed',{exact:true}).waitFor();
  assert.equal(await rows.nth(2).locator('time').textContent(),after);
  assert.equal(new URL(page.url()).searchParams.get('aoi'),aoi);
  assert.equal(new URL(page.url()).searchParams.get('profile'),profile);

  authority = state(1,b,'pending',verifiedA);
  await reloadStatus();
  await page.getByText('Current release verification unavailable',{exact:true}).waitFor();

  authority = state(2,b,'verified',verifiedB);
  lastVerified = null;
  await reloadStatus();
  await page.getByText('Verification endpoint unavailable · cached record',{exact:true}).waitFor();
  assert.equal(await page.getByText('Verified',{exact:true}).count(),0);

  lastVerified = {...verifiedB,candidateSha256:'d'.repeat(64)};
  await reloadStatus();
  assert.equal(await page.getByText('Verified',{exact:true}).count(),0);
  lastVerified = verifiedB;
  await reloadStatus();
  await page.getByText('Verified',{exact:true}).waitFor();
  assert.equal(await rows.nth(1).locator('.wb-full-hash').textContent(),b.identity.releaseId);
  assert.equal(await rows.nth(1).locator('time').textContent(),after);

  served = a;
  authority = state(3,a,'restoring',verifiedB);
  await reloadStatus();
  await page.getByText('Current release verification unavailable',{exact:true}).waitFor();
  assert.equal(await rows.nth(0).locator('.wb-full-hash').textContent(),b.identity.releaseId);
  await page.reload({waitUntil:'domcontentloaded'});
  await page.getByText('Restoration pending',{exact:true}).waitFor();
  assert.equal(await rows.nth(0).locator('.wb-full-hash').textContent(),a.identity.releaseId);
  lastVerified = {...verifiedA,verifiedAt:restoredAt};
  authority = state(3,a,'verified',lastVerified);
  await reloadStatus();
  await page.getByText('Verified',{exact:true}).waitFor();
  assert.equal(await rows.nth(1).locator('time').textContent(),restoredAt);

  await page.getByRole('button',{name:'Assets',exact:true}).click();
  await page.getByRole('button',{name:/Inspect.*generator/i}).click();
  await page.getByRole('tab',{name:'Evidence',exact:true}).click();
  const blender = page.getByRole('link',{name:'Blender validation evidence',exact:true});
  // The current original Studio GLB cannot inherit a native Blender receipt.
  const revisions = await fetch(new URL('data/entities/revisions.json',base)).then(response => response.json());
  const current = revisions.assets.find(row => row.id === 'ent_generator_portable_a' && row.current);
  assert.equal(current.validation.status,'unavailable');
  assert.equal(await blender.count(),0);
  const historical = revisions.assets.find(row => row.id === current.id && !row.current);
  assert.ok(historical,'native UI fixture needs a retained authored revision');
  const authored = await fetch(new URL('data/entities/'+historical.descriptor.file,base)).then(response => response.json());
  assert.equal(authored.lod0_source,undefined);
  await page.getByRole('button',{name:'Show revision history',exact:true}).click();
  await page.getByRole('button',{name:'Inspect revision '+historical.revision,exact:true}).click();
  await page.getByRole('tab',{name:'Evidence',exact:true}).click();
  assert.equal(await blender.count(),0,'candidate receipt does not certify a historical revision');
  assert.equal(await page.getByRole('link',{name:'Recorded Blender validation and export'}).count(),0);
  await page.getByRole('button',{name:'Evidence',exact:true}).click();
  const nativeCard = page.locator('article').filter({has:page.getByRole('heading',{name:'Fixture Blender validation',exact:true})});
  const nativeLink = nativeCard.getByRole('link',{name:'Source record',exact:true});
  assert.equal(await nativeLink.getAttribute('href'),new URL('evidence/native/blender.json',base).href);
  const receipt = await page.evaluate(async href => (await fetch(href)).json(),await nativeLink.getAttribute('href'));
  assert.equal(receipt.kind,'candidate-blender-ui');
  assert.equal(receipt.scope,'Synthetic UI test receipt');
  badIndex = true;
  await page.reload({waitUntil:'domcontentloaded'});
  await page.getByText('Some evidence downloads are unavailable',{exact:true}).waitFor();
  await page.getByText('Verified',{exact:true}).waitFor();
  assert.equal(await page.getByRole('heading',{name:'Fixture build verification'}).count(),0);

  badIndex = false;
  badChecksum = true;
  await page.reload({waitUntil:'domcontentloaded'});
  await page.getByText('Current release verification unavailable',{exact:true}).waitFor();
  await page.locator('.wb-evidence-release-row').nth(1).locator('time').waitFor();
  assert.equal(await rows.nth(0).locator('.wb-full-hash').count(),0);
  assert.equal(await rows.nth(1).locator('.wb-full-hash').textContent(),a.identity.releaseId);
  badChecksum = false;
  wrongSource = true;
  await page.reload({waitUntil:'domcontentloaded'});
  await page.getByText('Current release verification unavailable',{exact:true}).waitFor();
  await page.locator('.wb-evidence-release-row').nth(1).locator('time').waitFor();
  assert.equal(await rows.nth(0).locator('.wb-full-hash').count(),0);
  assert.equal(await rows.nth(1).locator('.wb-full-hash').textContent(),a.identity.releaseId);
  assert.deepEqual(errors,[]);
  console.log('PASS built workbench and simulated release endpoints: nested entry/Back, exact identity, pending, verified, restore, outages and evidence digest');
} finally {
  await browser.close();
}
