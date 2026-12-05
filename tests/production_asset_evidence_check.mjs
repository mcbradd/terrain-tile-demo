import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {launchBrowser} from './verification_browser.mjs';

const base = new URL(process.argv[2] ?? 'http://127.0.0.1:8293/');
const json = path => fetch(new URL(path,base)).then(response => response.json());
const cfg = await json('config.json');
assert.equal(cfg.asset_revisions,true);
assert.equal(cfg.asset_workflows,true);
const catalog = await json('data/entities/revisions.json');
const workflows = await json('data/workflows.json');
assert.equal(catalog.schema,1);
assert.equal(workflows.schema,1);
const generator = catalog.assets.find(row => row.id==='ent_generator_portable_a' && row.current);
assert.equal(generator.downloads.source_kind,'exact');
const recorded = JSON.parse(readFileSync(new URL('../data/public_asset_evidence/recorded-catalog.json',import.meta.url)));
const historical = catalog.assets.find(row => row.id === generator.id && !row.current &&
  recorded.revisions[`${row.id}/${row.revision}`]?.native_record);
assert.ok(historical,'retained historical revision with a native receipt');
const native = recorded.revisions[`${historical.id}/${historical.revision}`].native_record;
const nativeBytes = new Uint8Array(await (await fetch(new URL(native.file,base))).arrayBuffer());
assert.equal(createHash('sha256').update(nativeBytes).digest('hex'),native.sha256);
const nativeProof = JSON.parse(new TextDecoder().decode(nativeBytes));
assert.equal(nativeProof.asset.revision,historical.revision);
assert.equal(nativeProof.asset.id,historical.id);
assert.equal(nativeProof.portable_sha256,historical.descriptor.sha256);
const historicalDescriptor = await json('data/entities/'+historical.descriptor.file);
assert.equal(nativeProof.source_sha256,historicalDescriptor.source_blend_sha256);

const browser = await launchBrowser('chromium',{software:true});
if (!browser) throw new Error('Required Chromium browser unavailable');
try {
  const page = await browser.newPage({viewport:{width:1440,height:900}});
  const records = [];
  const errors = [];
  page.on('request',request => records.push(request.url()));
  page.on('pageerror',error => errors.push(error.message));
  await page.goto(base.href);
  await page.waitForFunction(() => window.tilepipe?.frameSurface?.coverage === 'settled');
  assert.equal(records.some(url => /workflows|revisions|\.blend/.test(url)),false);
  await page.getByRole('button',{name:'Assets',exact:true}).click();
  await page.getByRole('button',{name:/Inspect.*generator/i}).click();
  await page.getByRole('tab',{name:'Evidence',exact:true}).click();
  const source = page.getByRole('link',{name:'Download source asset',exact:true});
  await source.waitFor();
  const href = await source.getAttribute('href');
  assert.equal(href,new URL(generator.downloads.source,base).href);
  const bytes = await fetch(href).then(response => response.arrayBuffer());
  assert.equal(createHash('sha256').update(new Uint8Array(bytes)).digest('hex'),generator.downloads.source_sha256);
  const validationLink = page.getByRole('link',{name:'Source and export validation records'});
  if (generator.validation.file) {
    await validationLink.waitFor();
    assert.equal(await validationLink.getAttribute('href'),new URL(generator.validation.file,base).href);
  } else {
    assert.equal(generator.validation.status,'unavailable');
    assert.equal(await validationLink.count(),0,'original export must not inherit Blender proof');
  }
  await page.getByRole('button',{name:'Show revision history'}).click();
  await page.getByRole('button',{name:'Inspect revision '+generator.revision,exact:true}).waitFor();
  await page.getByRole('button',{name:'Inspect revision '+historical.revision,exact:true}).click();
  await page.getByRole('tab',{name:'Evidence',exact:true}).click();
  assert.equal(await validationLink.count(),0,'historical scope remains separate from current native certification');
  await page.getByRole('button',{name:'Scene',exact:true}).click();
  const guide = page.locator('#wb-guide-panel');
  if (cfg.portfolio) {
    await page.getByRole('button',{name:'Evidence',exact:true}).click();
    await page.locator('#asset-revision-history li').first().waitFor();
    assert.equal(await page.locator('#asset-revision-history li').count(),workflows.revisionHistory.length);
    await page.getByRole('button',{name:'Scene',exact:true}).click();
    await page.getByRole('button',{name:'Quick guide',exact:true}).click();
    for(let i=0;i<3;i++) await guide.getByRole('button',{name:'Next',exact:true}).click();
    await guide.getByRole('button',{name:'Inspect the recorded Perforce shelf',exact:true}).click();
  } else {
    await page.getByRole('button',{name:'Guide',exact:true}).click();
    await page.getByRole('button',{name:/^(3-minute workflow|Guided workflow)$/}).click();
    await guide.getByRole('button',{name:'Pause',exact:true}).click();
    for(let i=0;i<8 && !await guide.getByRole('button',{name:'Asset revision history',exact:true}).count();i++) {
      await guide.getByRole('button',{name:'Next',exact:true}).click();
    }
    await guide.getByRole('button',{name:'Asset revision history',exact:true}).click();
    await page.locator('#asset-revision-history li').first().waitFor();
    assert.equal(await page.locator('#asset-revision-history li').count(),workflows.revisionHistory.length);
    await guide.getByRole('button',{name:'Perforce workflow',exact:true}).click();
  }
  await page.getByText('Perforce workflow diagram',{exact:true}).click();
  assert.equal(await page.locator('#perforce-workflow > ol > li').count(),workflows.perforceWorkflow.length);
  const diagram = page.getByRole('link',{name:'Open record (new tab)',exact:true});
  assert.ok(await diagram.count() >= 2);
  assert.equal((await fetch(await diagram.first().getAttribute('href'))).ok,true);
  await guide.getByRole('button',{name:'Exit guide'}).click();
  assert.equal(await page.evaluate(() => window.tilepipe.workbench.getState().taskRoute),'scene');
  assert.deepEqual(errors,[]);
  console.log('PASS current source bytes and honest native scope, bound historical receipt, revision rows, Perforce diagram and guided return');
} finally {await browser.close();}
