import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';

const TIMEOUT = 15_000;
const GENERATOR = 'ent_generator_portable_a';
const REVISION_ROOT = 'data/entities/revisions.json';
const WORKFLOWS = 'data/workflows.json';
const SCOPE = {
  fixture: 'Component UI and published-projection fixture. Native execution and release identity are outside this fixture.',
  'frozen-runtime': 'Authenticated frozen-runtime UI and canonical source records. Supplemental release observations are outside this case.',
  candidate: 'Candidate UI with exact source records and release-bound workflow observations where applicable.',
  live: 'Live UI with exact source records and release-bound workflow observations where applicable.',
};

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const isDigest = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const button = (target,name) => target.getByRole('button',{name,exact:true});
const target = (page,name) => button(page.getByRole('navigation',{name:'Workbench'}),name);
const show = locator => locator.waitFor({state:'visible',timeout:TIMEOUT});
const app = page => page.evaluate(() => window.tilepipe.workbench.getState());
const settle = (page,aoi) => page.waitForFunction(id => {
  const renderer = window.tilepipe;
  const state = renderer?.workbench?.getState();
  return state?.aoi === id && state.contextRequest.status === 'ready' &&
    state.renderedContext?.aoi === id && state.renderedContext.coverage === 'settled' &&
    renderer.frameSurface?.id === state.renderedContext.activeSurfaceId;
},aoi,{timeout:TIMEOUT});
const focus = locator => locator.evaluate(element => element === document.activeElement);

function projectUrl(base,path) {
  const root = new URL(base);
  const url = new URL(path,root);
  assert.equal(url.origin,root.origin,'record keeps the project origin');
  assert.ok(url.pathname.startsWith(root.pathname),'record keeps the project path prefix');
  assert.equal(url.hash,'','record bytes have no fragment');
  assert.equal(url.search,'','record bytes have no query override');
  return url;
}

async function readBytes(base,path) {
  const url = projectUrl(base,path);
  const response = await fetch(url,{redirect:'error',signal:AbortSignal.timeout(TIMEOUT)});
  assert.equal(response.status,200,'record HTTP status for '+path);
  return Buffer.from(await response.arrayBuffer());
}

async function readRecord(base,path) {
  const bytes = await readBytes(base,path);
  return {bytes,document:JSON.parse(bytes)};
}

async function navigateScene(page,base,aoi) {
  const url = new URL(base);
  url.searchParams.set('aoi',aoi);
  await page.goto(url.href,{waitUntil:'domcontentloaded'});
  await settle(page,aoi);
}

async function fields(locator) {
  await show(locator.locator('dt').first());
  return locator.evaluate(source => Object.fromEntries([...source.querySelectorAll('dt')].map(node =>
    [node.textContent.trim(),node.nextElementSibling.textContent.trim()])));
}

async function disclosure(page,route) {
  if (route === 'scene') {
    const panel = page.getByRole('complementary',{name:'Features'});
    if (!await panel.isVisible()) {
      const toggle=button(page,'Show features');
      if (!await toggle.isVisible()) await page.locator('.wb-help > summary').press('Enter');
      await toggle.press('Enter');
    }
    const source = panel.locator('[data-wb-provenance]');
    await show(source);
    if (await source.getAttribute('open') === null) await source.locator('summary').press('Enter');
    return source;
  }
  const source = page.locator('.wb-evidence-provenance');
  await show(source.getByRole('heading',{name:'Source and provenance',exact:true}));
  return source;
}

async function gridFacts(base,aoi) {
  assert.match(aoi,/^[a-z0-9_]+$/);
  const path = 'data/'+aoi+'/source-grid.json';
  const [{document:grid},{document:tile},registry] = await Promise.all([
    readRecord(base,path),readRecord(base,'data/'+aoi+'/tile.json'),
    readFile(new URL('../data/source/'+aoi+'_src.json',import.meta.url),'utf8').then(JSON.parse),
  ]);
  assert.equal(grid.kind,'canonical-source-grid');
  assert.equal(grid.aoi,aoi);
  assert.equal(tile.tile_id,aoi);
  assert.equal(grid.sha256,tile.terrain_geometry.grid_sha256);
  assert.ok(isDigest(grid.sha256));
  assert.equal(grid.file,'source-grid.npy');
  const payload = await readBytes(base,'data/'+aoi+'/'+grid.file);
  assert.equal(payload.length,grid.bytes);
  assert.equal(sha256(payload),grid.sha256,'typed descriptor identifies the actual published grid bytes');
  for (const key of ['crop_sha256','credit','retrieved_utc']) {
    assert.equal(grid.source[key],registry[key],aoi+' independently committed '+key);
    assert.equal(tile.source[key],registry[key],aoi+' runtime '+key);
  }
  assert.deepEqual(tile.source.urls,registry.urls);
  assert.equal(tile.source.product,grid.source.product);
  assert.equal(tile.crs.epsg,grid.crs.epsg);
  assert.equal(tile.crs.vertical_datum,grid.crs.vertical_datum);
  assert.equal(tile.cell_m,grid.cell_m);
  assert.equal(grid.crs.horizontal_units,'m');
  assert.equal(grid.crs.vertical_units,'m');
  assert.equal(grid.nodata.encoding,'NaN');
  assert.match(grid.nodata.analysis,/indeterminate.*missing source triangle/i);
  assert.equal(grid.diagonal,'ne-sw');
  assert.match(grid.transforms.join(' '),/bilinear.*UTM.*pixel-centred.*northeast-to-southwest/i);

  const stamp = registry.acquisition_utc ?? null;
  assert.equal(tile.source.acquisition_utc ?? null,stamp,'source date is not a retrieval or HTTP modification date');
  assert.equal(grid.source.vertical_uncertainty_m ?? null,registry.vertical_uncertainty_m ?? null);
  assert.equal(grid.source.vertical_uncertainty_basis ?? null,registry.vertical_uncertainty_basis ?? null);
  const uncertainty = grid.source.vertical_uncertainty_basis && Number.isFinite(grid.source.vertical_uncertainty_m)
    ? grid.source.vertical_uncertainty_m+' m' : 'Unknown';
  return {aoi,path,grid,expected:{
    'Elevation product':grid.source.product,'Source date':stamp?.slice(0,10) ?? 'Unavailable',
    Retrieved:registry.retrieved_utc.slice(0,10),'Horizontal CRS':'EPSG:'+grid.crs.epsg,
    'Horizontal units':'Metres','Vertical datum':grid.crs.vertical_datum,'Vertical units':'Metres',
    'Cell spacing':grid.cell_m+' m','Source uncertainty':uncertainty,'Mesh approximation':tile.terrain_geometry.version,
  }};
}

async function assertSources(source,record,base,{requireLink}) {
  const visible = await fields(source);
  for (const [label,value] of Object.entries(record.expected)) {
    assert.equal(visible[label],value,record.aoi+' '+label);
  }
  assert.match(visible['NoData policy'],/missing source triangle.*indeterminate/i);
  assert.match(visible['Transform history'],/UTM.*bilinear.*cell centres.*NE.SW/i);
  assert.match(visible['Coordinate check'],/horizontal conversion within 2 m of the decoded 1 m cell centre/i);
  const descriptor = source.getByRole('link',{name:/source grid descriptor/i});
  if (requireLink || await descriptor.count()) {
    await show(descriptor);
    assert.equal(await descriptor.getAttribute('href'),projectUrl(base,record.path).href);
  }
  return visible;
}

export async function checkProvenanceTask({page,base,config,mode}) {
  assert.ok(SCOPE[mode],'explicit provenance verification scope');
  const places = Object.keys(config.aois);
  assert.equal(places.length,2);
  const records = await Promise.all(places.map(aoi => gridFacts(base,aoi)));
  assert.notEqual(records[0].grid.sha256,records[1].grid.sha256);
  const options = {requireLink:mode !== 'fixture'};
  const [first,second] = records;

  await navigateScene(page,base,first.aoi);
  const firstScene = await assertSources(await disclosure(page,'scene'),first,base,options);
  await target(page,'Evidence').press('Enter');
  const report = await disclosure(page,'evidence');
  assert.deepEqual(await assertSources(report,first,base,options),firstScene);

  // Delay a real request and inspect its predecessor in the ordinary evidence page.
  // The delayed bytes are the unchanged target AOI, and the assertion is about scope.
  let unblock;
  const delay = new Promise(resolve => {unblock = resolve;});
  let intercept;
  const started = new Promise(resolve => {intercept = resolve;});
  const path = 'data/'+second.aoi+'/tile.json';
  const requestPattern = '**/'+path;
  let resumed;
  const hold = route => {
    resumed = delay.then(() => route.continue());
    intercept(route.request().url());
    return resumed;
  };
  await page.route(requestPattern,hold);
  try {
    await page.getByLabel('Place',{exact:true}).selectOption(second.aoi);
    const timeout = AbortSignal.timeout(TIMEOUT);
    const requestedUrl = await Promise.race([started,new Promise((_,reject) => timeout.addEventListener('abort',() =>
      reject(new Error('The requested second AOI did not ask for its source tile')),{once:true}))]);
    assert.equal(requestedUrl,projectUrl(base,path).href,'place change from Evidence keeps the project data base');
    const held = await app(page);
    assert.equal(held.aoi,second.aoi);
    assert.equal(held.renderedContext.aoi,first.aoi);
    assert.deepEqual(await fields(report),firstScene);
    await show(page.getByText(/showing the rendered context while the requested context loads/i));
  } finally {
    unblock();
    await resumed;
    await page.unroute(requestPattern,hold);
  }
  await settle(page,second.aoi);
  const secondEvidence = await assertSources(report,second,base,options);
  assert.notEqual(secondEvidence['Horizontal CRS'],firstScene['Horizontal CRS']);
  assert.notEqual(secondEvidence.Retrieved,firstScene.Retrieved);
  await target(page,'Scene').press('Enter');
  assert.deepEqual(await assertSources(await disclosure(page,'scene'),second,base,options),secondEvidence);
  return {scope:SCOPE[mode],counts:{places:2,fields:Object.keys(firstScene).length,canonicalGridPayloads:2,heldPlaceSwitches:1},steps:[
    'Read source and provenance for both AOIs in Scene and Evidence.',
    'Match typed grid and runtime fields to the committed source registry and distinguish horizontal checks, source uncertainty and mesh approximation.',
    'Hold the second real AOI request and verify that only the explicitly retained rendered context is shown before switching to the new source.',
  ]};
}

async function openChapter(page) {
  const guide = page.locator('#wb-guide-panel');
  const entry = button(page,'Guide');
  await entry.press('Enter');
  await button(guide,'3-minute workflow').press('Enter');
  await button(guide,'Pause').press('Enter');
  for (let i = 0; i < 4; i += 1) await button(guide,'Next').press('Enter');
  await show(guide.getByRole('heading',{name:'Revision and checkout',exact:true}));
  await show(button(guide,'Resume'));
  return guide;
}

async function readWorkflowRows(base,section,expected) {
  const items = section.locator(':scope > ol > li');
  await show(items.first());
  assert.equal(await items.count(),expected.length);
  return Promise.all(expected.map(async (row,index) => {
    const item = items.nth(index);
    assert.equal(await item.locator('strong').textContent(),row.label);
    await show(item.getByText(row.detail,{exact:true}));
    if (row.changelist) await show(item.getByText('Changelist '+row.changelist,{exact:true}));
    const link = item.getByRole('link',{name:/^Inspect result\b/});
    const url = projectUrl(base,row.artifact).href;
    assert.equal(await link.getAttribute('href'),url);
    const {bytes,document} = await readRecord(base,row.artifact);
    assert.equal(sha256(bytes),row.digest,'user-accessible record digest for '+row.label);
    assert.equal(document.schema,1);
    return {item,link,url,document};
  }));
}

async function openRecord(page,{link,url},mode) {
  if (mode === 'fixture' && await link.getAttribute('target') !== '_blank') {
    const verifier = await page.context().browser().newPage();
    try {
      const response = await verifier.goto(url,{waitUntil:'domcontentloaded'});
      assert.equal(response.status(),200);
    } finally {await verifier.close();}
    return 0;
  }
  assert.equal(await link.getAttribute('target'),'_blank','record navigation preserves the active guide tab');
  assert.match(await link.getAttribute('rel'),/\bnoopener\b/);
  const [child] = await Promise.all([
    page.context().waitForEvent('page',{timeout:TIMEOUT}),link.press('Enter'),
  ]);
  try {
    await child.waitForURL(url,{waitUntil:'domcontentloaded',timeout:TIMEOUT});
  } finally {
    await child.close();
  }
  return 1;
}

async function leaveEvidence(page,guide,action,original) {
  await button(page,'Return to guide chapter').press('Enter');
  await show(guide.getByRole('heading',{name:'Revision and checkout',exact:true}));
  await show(button(guide,'Resume'));
  assert.equal(await focus(action),true,'visible return control restores exact guide action focus');
  const result = await app(page);
  assert.equal(result.taskRoute,original.taskRoute);
  assert.equal(result.aoi,original.aoi);
  assert.equal(result.contentProfile,original.contentProfile);
  assert.equal(result.renderedContext.activeSurfaceId,original.renderedContext.activeSurfaceId);
  assert.deepEqual(result.selectedItem,original.selectedItem);
}

function lifecycle(records,assetRows) {
  const steps = records.map(row => row.document);
  assert.ok(steps.every(row => row.kind === 'recorded-asset-lifecycle-step' && row.asset === GENERATOR));
  assert.deepEqual(steps.map(row => [row.action,row.status]),
    [['register','FAIL'],['promote','FAIL'],['register','PASS'],['promote','PASS'],['rollback','PASS']]);
  assert.ok(steps.every((row,index) => Number.isSafeInteger(row.event) && (index === 0 || row.event > steps[index-1].event)));
  const [rejected,,corrected,promoted,rolledBack] = steps;
  assert.equal(rejected.gate,'asset_gate_failure');
  assert.ok(isDigest(rejected.staged_digest));
  assert.equal(rejected.candidate.revision,corrected.revision.revision);
  assert.notEqual(rejected.candidate.digest,corrected.revision.digest);
  assert.deepEqual(corrected.revision,promoted.revision);
  assert.ok(isDigest(corrected.validation_id));
  assert.equal(corrected.validation_id,promoted.validation_id);
  const diff = corrected.diff;
  const generator = revision => assetRows.find(row => row.id === GENERATOR && row.revision === revision.revision);
  const before = generator(rolledBack.revision);
  const after = generator(corrected.revision);
  assert.equal(before.digest,rolledBack.revision.digest);
  assert.equal(after.digest,corrected.revision.digest);
  assert.equal(before.source_refs[0].sha256,diff.source_before);
  assert.equal(after.source_refs[0].sha256,diff.source_after);
  assert.ok(isDigest(diff.base_color_before) && isDigest(diff.base_color_after));
  assert.notEqual(diff.base_color_before,diff.base_color_after);
  assert.deepEqual(diff.triangle_delta,after.lods.map(row => row.tris-before.lods.find(old => old.n === row.n).tris));
  assert.ok(promoted.impact.length > 0);
  assert.deepEqual(promoted.impact.map(({before,after,...exact}) => {
    assert.equal(before,'active');
    assert.equal(after,'broken');
    return {...exact,before:'broken',after:'active'};
  }),rolledBack.impact,'rollback restores the same dependent revisions and exports');
}

function p4Records(records) {
  const docs = records.map(row => row.document);
  assert.ok(docs.every(row => row.kind === 'recorded-perforce-step'));
  docs.forEach(row => assert.deepEqual(row.clients,['demo_author','demo_reviewer']));
  const [lock,branch,rejected,checker,corrected,merge,release,pinned] = docs.map(row => row.result);
  assert.equal(lock.file_type,'binary+l');
  assert.equal(lock.initial_owner,'demo_author');
  assert.equal(lock.owner_after_release,'demo_reviewer');
  assert.equal(rejected.outcome,'FAIL');
  assert.equal(rejected.failure,'asset_gate_failure');
  assert.ok(rejected.exit_code !== 0 && !rejected.submitted_change);
  assert.ok(isDigest(rejected.workspace_sha256) && isDigest(rejected.staged_portable_sha256));
  assert.notEqual(rejected.workspace_sha256,rejected.staged_portable_sha256);
  assert.notEqual(rejected.staged_digest,corrected.staged_digest);
  for (const [error,code] of [[checker.error,'checker_error'],[checker.timeout,'checker_timeout']]) {
    assert.equal(error.failure,code);
    assert.equal(error.outcome,'FAIL');
    assert.equal(error.pending_change,rejected.pending_change);
  }
  assert.equal(corrected.submitted_change,rejected.pending_change);
  assert.equal(corrected.pending_change,rejected.pending_change);
  assert.equal(merge.conflicting_chunks,1);
  assert.ok(isDigest(merge.conflict_sha256));
  assert.ok(isDigest(pinned.head_sha256) && isDigest(pinned.pinned_sha256));
  assert.notEqual(pinned.head_sha256,pinned.pinned_sha256);
  const accepted = [branch,corrected,merge,release,pinned];
  for (const row of accepted) {
    assert.equal(row.outcome,'PASS');
    assert.equal(row.exit_code,0);
    assert.equal(row.pending_change,row.submitted_change);
    assert.ok(isDigest(row.checker_sha256) && isDigest(row.staged_digest) && isDigest(row.candidate.digest));
  }
  assert.equal(merge.staged_digest,corrected.staged_digest);
  assert.equal(release.staged_digest,corrected.staged_digest);
  assert.deepEqual(release.candidate,corrected.candidate);
  assert.deepEqual(release.cleanup,{listener_closed:true,process_exited:true,sandbox_removed:true});
}

async function boundWorkflowRecords(base,workflow,revisions,config) {
  const {document:info} = await readRecord(base,'release-info.json');
  const {document:index} = await readRecord(base,'data/evidence.json');
  assert.ok(isDigest(info.contentId),'immutable release content ID required');
  assert.equal(info.sourceCommit,config.sourceCommit);
  const observations = [...(index.projectObservations ?? []),...Object.values(index.contexts ?? {})
    .flatMap(profiles => Object.values(profiles).flatMap(row => row.observations))];
  for (const [role,family,native,kind] of [
    ['w07-lifecycle','revisionHistory','evidence/native/lifecycle.json','candidate-asset-lifecycle'],
    ['w08-p4','perforceWorkflow','evidence/native/p4.json','candidate-p4-workflow'],
  ]) {
    const items = observations.filter(row => row.role === role);
    assert.equal(items.length,1,'exact admitted '+role+' role');
    const [item] = items;
    assert.equal(item.applicability,'current');
    assert.ok(isDigest(item.observationId));
    const {document:observation} = await readRecord(base,item.path);
    assert.equal(observation.observation_id,item.observationId);
    assert.deepEqual(observation.record,item.record);
    assert.equal(item.record.content_id,info.contentId);
    assert.equal(item.record.kind,'deterministic_check');
    assert.equal(item.record.status,'pass');
    const artifact = item.record.artifacts.find(row => row.path === native);
    assert.ok(artifact,'current observation names the corresponding native artefact');
    const {bytes,document} = await readRecord(base,native);
    assert.equal(sha256(bytes),artifact.sha256);
    assert.equal(document.kind,kind);
    assert.equal(document.source_sha,info.sourceCommit);
    assert.equal(document.content_id,info.contentId);
    assert.equal(document.workflows_sha256,sha256(workflow.bytes));
    assert.deepEqual(document.records,Object.fromEntries(workflow.document[family].map(row => [row.artifact,row.digest])));
    if (role === 'w07-lifecycle') assert.equal(document.asset_revisions_sha256,sha256(revisions.bytes));
  }
}

async function inspectAffectedScenes(page,base,config,revisions) {
  const current = revisions.find(row => row.id === GENERATOR && row.current);
  assert.ok(current,'published current generator');
  const scenes = current.direct_uses.filter(row => row.type === 'scene');
  assert.deepEqual(scenes.map(row => row.id).sort(),Object.keys(config.aois).sort());
  await target(page,'Assets').press('Enter');
  await page.getByRole('button',{name:/^Inspect .*generator/i}).press('Enter');
  await page.getByRole('tab',{name:'Evidence',exact:true}).press('Enter');
  await button(page,'Show revision history').press('Enter');
  const used = page.getByText(/^Where used/);
  await show(used);
  const visible = await used.textContent();
  for (const review of scenes) {
    const {document:scene} = await readRecord(base,'data/'+review.id+'/scene.json');
    const count = scene.instances.filter(row => row.entity === GENERATOR).length;
    assert.ok(count > 0);
    assert.equal(count,review.placement_count);
    assert.ok(visible.includes('scene: '+review.id+' · '+count+' placement'));
  }
  return scenes.length;
}

export async function checkOperationsTask({page,base,config,mode}) {
  assert.ok(SCOPE[mode],'explicit workflow verification scope');
  if (mode === 'frozen-runtime') return {unavailable:'T12 requires the final supplemental W07/W08 observations'};
  if (!config.asset_workflows || !config.asset_revisions) {
    return {unavailable:'Published revision and Perforce producer records are required'};
  }
  const [workflow,revisions] = await Promise.all([readRecord(base,WORKFLOWS),readRecord(base,REVISION_ROOT)]);
  assert.equal(workflow.document.schema,1);
  assert.equal(revisions.document.schema,1);
  const {revisionHistory,perforceWorkflow,perforceDiagram} = workflow.document;
  assert.ok(revisionHistory.length && perforceWorkflow.length);
  if (mode !== 'fixture') await boundWorkflowRecords(base,workflow,revisions,config);

  await navigateScene(page,base,config.aoi);
  const prior = await app(page);
  const guide = await openChapter(page);
  const revisionAction = button(guide,'Asset revision history');
  await revisionAction.press('Enter');
  const revisionSection = page.locator('#asset-revision-history');
  const revisionHeading = revisionSection.getByRole('heading',{name:'Asset revision history',exact:true});
  await show(revisionHeading);
  assert.equal(await focus(revisionHeading),true);
  await show(revisionSection.getByText('Read-only workflow evidence',{exact:true}));
  const revisionRows = await readWorkflowRows(base,revisionSection,revisionHistory);
  lifecycle(revisionRows,revisions.document.assets);
  const corrected = revisionRows[2];
  await corrected.item.locator('summary').press('Enter');
  await show(corrected.item.getByText(revisionHistory[2].digest,{exact:true}));
  let recordTabs = await openRecord(page,corrected,mode);
  await leaveEvidence(page,guide,revisionAction,prior);

  const p4Action = button(guide,'Perforce workflow');
  await p4Action.press('Enter');
  const p4Section = page.locator('#perforce-workflow');
  const p4Heading = p4Section.getByRole('heading',{name:'Perforce workflow',exact:true});
  await show(p4Heading);
  assert.equal(await focus(p4Heading),true);
  await show(p4Section.getByText('Read-only workflow evidence',{exact:true}));
  const synthetic = p4Section.getByText(/synthetic (demo )?clients/i);
  if (mode !== 'fixture' || await synthetic.count()) await show(synthetic);
  const p4Rows = await readWorkflowRows(base,p4Section,perforceWorkflow);
  p4Records(p4Rows);

  const diagram = p4Section.locator('details').filter({hasText:'Perforce workflow diagram'});
  await diagram.locator('summary').press('Enter');
  const edges = diagram.locator('ol > li');
  assert.deepEqual(perforceDiagram.edges.map(row => [row.from,row.to]),
    [['main','development'],['development','main'],['main','release']]);
  assert.equal(await edges.count(),perforceDiagram.edges.length);
  for (const [index,expected] of perforceDiagram.edges.entries()) {
    const edge = edges.nth(index);
    const names = perforceDiagram.nodes;
    const description = names.find(row => row.id === expected.from).title+' → '+names.find(row => row.id === expected.to).title;
    assert.ok((await edge.textContent()).includes(description));
    await show(edge.getByText(expected.operation+' · changelist '+expected.change,{exact:true}));
    const source = perforceWorkflow.find(row => row.artifact.endsWith('/'+expected.record+'.json'));
    assert.equal(source.changelist,expected.change);
    const link = edge.getByRole('link',{name:/^Open record\b/});
    const url = projectUrl(base,source.artifact).href;
    assert.equal(await link.getAttribute('href'),url);
    recordTabs += await openRecord(page,{link,url},mode);
  }
  for (const key of ['perforce-checkout','perforce-rejected','perforce-checker','perforce-corrected','perforce-pinned']) {
    const index = perforceWorkflow.findIndex(row => row.artifact.endsWith('/'+key+'.json'));
    assert.ok(index >= 0,'navigable '+key+' record');
    recordTabs += await openRecord(page,p4Rows[index],mode);
  }
  await leaveEvidence(page,guide,p4Action,prior);
  await button(guide,'Exit guide').press('Enter');
  await guide.waitFor({state:'hidden',timeout:TIMEOUT});
  assert.equal(await focus(button(page,'Guide')),true,'guide exit restores its opener');
  const sceneCount = await inspectAffectedScenes(page,base,config,revisions.document.assets);
  return {scope:SCOPE[mode],counts:{revisionRecords:revisionRows.length,perforceRecords:p4Rows.length,
    diagramEdges:perforceDiagram.edges.length,affectedScenes:sceneCount,guideReturns:2,recordTabs},steps:[
    'Start the paused Revision and checkout chapter and open both named evidence entries.',
    'Read the identity-bound rejected, corrected, promoted and rollback records and compare the geometry/material diff and where-used scene placements.',
    'Open the branch diagram and inspect exclusive lock, conflict resolution, rejected and corrected staged-byte checks, promotion and pinned dependency records.',
    'Return to the same paused chapter, rendered context and exact launching focus twice, then exit to the Guide control.',
  ]};
}
