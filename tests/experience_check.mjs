import assert from 'node:assert/strict';
import {mkdir,readFile,realpath,writeFile} from 'node:fs/promises';
import {isAbsolute,relative,resolve,sep} from 'node:path';
import {parseArgs} from 'node:util';
import {launchBrowser} from './verification_browser.mjs';
import {digest,inspectCandidate,projectBase,sha256} from '../tools/release/experience_identity.mjs';
import {liveSelection,PAGES_BASE} from '../tools/release/live_experience_identity.mjs';
import {checkLiveStatus} from '../tools/release/live_status_check.mjs';
import {launchStableBrowser,STABLE_BROWSERS} from '../tools/release/stable_browser.mjs';
import {layoutCases,PLANNED_VIEWPORTS,settled,TASK_IDS,taskFunctions,TRANSITION_IDS} from './experience_tasks.mjs';
import {runProcess} from './verification_process.mjs';

const {values} = parseArgs({options:{
  'base-url':{type:'string',default:'http://127.0.0.1:8293/'},
  browsers:{type:'string',default:'chrome,edge,firefox'},
  mode:{type:'string',default:'candidate'},
  out:{type:'string',default:'build/audit/experience/candidate'},
  story:{type:'string',default:'W10E.3'},
  sample:{type:'boolean'},list:{type:'boolean'},screenshots:{type:'boolean'},
  candidate:{type:'string'},'content-manifest-sha256':{type:'string'},'source-sha':{type:'string'},'browser-versions':{type:'string'},
  'browser-shard':{type:'string'},'release-manifest-sha256':{type:'string'},
  'release-id':{type:'string'},generation:{type:'string'},transition:{type:'string'},'case-shard':{type:'string'},fixture:{type:'boolean'},
}});
const frozenOnly = values.mode === 'frozen-runtime';
const live = values.mode === 'live';
const phase = live && values.fixture ? 'loopback-fixture' : values.mode;
if ((!frozenOnly && !live && values.mode !== 'candidate') || values.story !== 'W10E.3') {
  throw new Error('Select the frozen-runtime, candidate or live W10E.3 matrix.');
}
const CORE_TASKS = ['T01','T03','T06','T11'];
const browserNames = [...new Set(values.browsers.split(','))];
if (!browserNames.length || browserNames.some(name => !['chrome','edge','firefox'].includes(name))) throw new Error('Browser list invalid');
const base = new URL(values['base-url']);
if (!['https:','http:'].includes(base.protocol) || !base.pathname.endsWith('/') ||
    base.search || base.hash || base.username || base.password) throw new Error('Expected a project directory URL');

const viewports = PLANNED_VIEWPORTS.map(viewport => ({id:viewport.join('x'),viewport}));
viewports.push({id:'zoom200-emulated',viewport:[720,450],layoutSimulation:'200% zoom via effective CSS viewport'},
  {id:'text150',viewport:[390,844],textScale:1.5},
  {id:'keyboard-short-emulated',viewport:[390,430],layoutSimulation:'virtual keyboard via reduced usable viewport'});
const layouts = viewports.flatMap(layout => ['fine','touch'].map(pointer => ({...layout,pointer})));
const LAYOUT_IDS = ['L01','L02','L03','L04','L05','L06'];
const matrix = (names,variants) => names.flatMap(browser => [
  ...variants.flatMap(variant => LAYOUT_IDS.map(id => ({id:'W10E.3:' + id + ':' + browser + ':' + variant.id + ':' + variant.pointer,
    browser,idCode:id,variant}))),
  ...[...TASK_IDS,...TRANSITION_IDS].map(id => ({id:'W10E.3:' + id + ':' + browser,browser,idCode:id})),
]);
const faults = {L05:'controlled-startup-outage',T03:'controlled-chunk-delay',T06:'local-replay-fixture',
  T08:'xr-simulation',T09:'portable-validation-fixture',T10:'controlled-streaming-fault',T13:'controlled-attempt-outage',
  T15:'controlled-unity-loader-fault',P05:'xr-simulation',P06:'controlled-unity-loader-fault'};
const expected = matrix(STABLE_BROWSERS,layouts).filter(row => !frozenOnly || CORE_TASKS.includes(row.idCode))
  .map(row => {
    const scenario = faults[row.idCode] ?? (row.browser === 'firefox' && ['P03','P04'].includes(row.idCode) ? 'same-origin-resize-host' : null);
    return live && scenario ? {...row,id:row.id+':'+scenario,scenario} : row;
  });
const shardOf = row => row.variant ? [row.browser,row.variant.id,row.variant.pointer].join(':') : row.id;
const browserShard = values['browser-shard'];
const releaseManifestSha256 = values['release-manifest-sha256'];
const selected = expected.filter(row => (!values['case-shard'] || shardOf(row) === values['case-shard']) &&
  (browserShard === undefined || row.browser === browserShard));
const inventory = {schema:1,phase,story:'W10E.3',cases:expected};
if (values.list) {
  console.log(JSON.stringify(inventory,null,2));
  process.exit(0);
}

const artifactDir = resolve(values.out);
const fullCandidate = values.candidate !== undefined;
if (browserShard !== undefined) {
  if (values.mode !== 'candidate' || !fullCandidate || !STABLE_BROWSERS.includes(browserShard) ||
      !digest(releaseManifestSha256) || !selected.length ||
      base.protocol !== 'http:' || base.hostname !== '127.0.0.1') {
    throw new Error('A browser shard requires a stable browser and an exact sealed candidate served on loopback.');
  }
} else if (releaseManifestSha256 !== undefined) {
  throw new Error('The sealed manifest digest belongs to a candidate browser shard.');
}
if ((live && (!fullCandidate || !digest(values['release-id']) || !values['case-shard'] || !selected.length)) ||
    (!live && (values['case-shard'] || values.fixture))) {
  throw new Error('Live cases require an exact release, candidate directory and expected shard.');
}
if (live && (values.fixture ? !['127.0.0.1','localhost'].includes(base.hostname) : base.href !== PAGES_BASE)) {
  throw new Error('Use the public Pages origin for live observations.');
}
const runtime = ['index.html','app.js','workbench.css','library/index.html','report/index.html',
  ...(!frozenOnly ? ['walkthrough/index.html','unity/index.html'] : [])];
const expectedSourceCommit = frozenOnly ? values['source-sha'] : undefined;
if (frozenOnly && (!fullCandidate || !/^[a-f0-9]{40}$/.test(expectedSourceCommit ?? ''))) {
  throw new Error('Frozen-runtime tasks need --candidate and the authenticated --source-sha');
}
let binding;
let versions;
let liveIdentity;
const shardBinding = browserShard === undefined ? {} : {browserShard,releaseManifestSha256};
async function verifyShardRelease(candidate) {
  const [manifest,detached] = await Promise.all([
    candidate.served('release-manifest.json'),
    candidate.served('release-manifest.sha256'),
  ]);
  assert.equal(sha256(manifest),releaseManifestSha256,'Candidate browser shard release manifest differs');
  assert.equal(detached.toString('ascii').trim(),releaseManifestSha256,'Candidate browser shard detached digest differs');
}
const liveScope = {releaseId:values['release-id'],generation:Number(values.generation),transition:values.transition};
if (fullCandidate) {
  projectBase(base.href);
  if (values.sample || !digest(values['content-manifest-sha256']) || !values['browser-versions'] ||
      [...browserNames].sort().join() !== [...STABLE_BROWSERS].sort().join()) {
    throw new Error('The acceptance run requires the frozen manifest digest and every declared stable browser');
  }
  versions = JSON.parse(await readFile(values['browser-versions'],'utf-8'));
  if (!versions || Object.keys(versions).length !== STABLE_BROWSERS.length ||
      !STABLE_BROWSERS.every(name => /^\d+(?:\.\d+)+$/.test(versions[name] ?? ''))) {
    throw new Error('Trusted stable browser versions are required');
  }
  binding = await inspectCandidate(values.candidate,base,{expectedManifestSha:values['content-manifest-sha256'],expectedSourceCommit,requiredRuntime:runtime});
  if (live) liveIdentity = await liveSelection(binding,base,liveScope);
  if (browserShard !== undefined) await verifyShardRelease(binding);
}
const outside = path => {
  if (!binding) return;
  const rel = relative(binding.root,path);
  if (rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..'+sep))) {
    throw new Error('Experience receipts must be written outside the candidate');
  }
};
outside(artifactDir);
await mkdir(artifactDir,{recursive:true});
outside(await realpath(artifactDir));
const put = async (file,value) => {
  const serialized = JSON.stringify(value,null,2)+'\n';
  await writeFile(resolve(artifactDir,file),serialized,{flag:fullCandidate ? 'wx' : 'w'});
  return sha256(serialized);
};
const ids = {contentId:binding?.contentId ?? null,contentManifestSha256:binding?.manifestSha ?? null,
  sourceCommit:binding?.sourceCommit ?? null,...liveIdentity};
const expectedManifestSha256 = await put('expected.json',{...inventory,...ids,browserVersions:versions ?? null});
const config = binding?.config ?? await fetch(new URL('config.json',base)).then(response => {
  if (!response.ok) throw new Error('Candidate config unavailable');
  return response.json();
});
if (fullCandidate) await Promise.all(Object.keys(config.aois).map(aoi => binding.runtime('report/'+aoi+'/index.html')));
const records = new Map();
const hostedCandidate = fullCandidate && !live && process.env.GITHUB_ACTIONS === 'true';
if (hostedCandidate) process.env.TERRAIN_HOSTED_CANDIDATE = '1';
const requestedLayouts = frozenOnly ? [] : values.sample ? layouts.filter(({id}) => ['1024x768','320x568','844x390'].includes(id)) : layouts;
const requestedTasks = frozenOnly ? CORE_TASKS : values.sample ? ['T01','T02','T03','T04','T05','T06','T07','T09','T11','P01','P02','P03','P04'] :
  [...TASK_IDS,...TRANSITION_IDS];

async function reuseCheckedCase(browser,id) {
  const checks = id === 'T10' ? ['production_analysis_check.mjs','production_streaming_check.mjs'] :
    id === 'T14' ? ['production_benchmark_check.mjs'] : id === 'T13' ? ['production_release_status_check.mjs'] :
      ['production_xr_check.mjs'];
  const scope = id === 'T10' ? 'browser-functional' : id === 'T14' ? 'visitor-local functional capture' :
    id === 'T13' ? 'isolated deployment pointer transitions exercised through candidate UI' :
      'simulated XR and real software WebGL framebuffer';
  const deadline = performance.now() + (hostedCandidate && id === 'T10' ? 235000 : 115000);
  const steps = [];
  for (const check of checks) {
    const timeoutMs = Math.ceil(deadline - performance.now());
    if (timeoutMs <= 0) throw new Error(`No time left to run ${check}`);
    const run = await runProcess(process.execPath,[resolve('tests',check),base.href],{
      env:{...process.env,EXPERIENCE_BROWSER:browser,EXPERIENCE_STABLE:fullCandidate?'1':'0'},timeoutMs,
    });
    if (run.timedOut) throw new Error(`${check} exceeded its ${timeoutMs} ms child-process watchdog`);
    if (run.exitCode !== 0) throw new Error((run.error || run.stderr || run.stdout || String(run.exitCode)).trim());
    steps.push(run.stdout.trim());
  }
  return {steps,scope};
}

async function firefoxResizeTask(page,id) {
  // Native window resizing can block in headless Gecko. A same-origin frame
  // provides an exact CSS viewport while retaining the candidate document and focus.
  const shell = new URL('experience-viewport-fixture.html',base);
  await page.route(shell.href,route => route.fulfill({contentType:'text/html',
    body:'<!doctype html><html><title>Viewport test host</title><iframe title="Candidate viewport" style="border:0;width:1440px;height:900px"></iframe></html>'}));
  await page.goto(shell.href);
  const frameElement = page.locator('iframe');
  const frame = await (await frameElement.elementHandle()).contentFrame();
  const resize = async ({width,height}) => {
    await frameElement.evaluate((element,value) => {
      element.style.width = value.width+'px';
      element.style.height = value.height+'px';
    },{width,height});
    await frame.waitForFunction(({width,height}) => innerWidth === width && innerHeight === height,{width,height});
  };
  const steps = await taskFunctions(frame,base,config,{resize,pointer:page.mouse,networkPage:page})[id]();
  return {scope:'browser-functional in a same-origin resizable CSS viewport',steps};
}

async function timed(action,timeout = 25000) {
  let timer;
  try {
    return await Promise.race([action(),new Promise((_,reject) => {
      timer = setTimeout(() => reject(new Error('Case exceeded its time limit')),timeout);
    })]);
  } finally {clearTimeout(timer);}
}

if (fullCandidate) process.env.EXPERIENCE_STABLE = '1';
const caseFiles = [];
const executionBrowsers = live ? [...new Set(selected.map(row => row.browser))] :
  browserShard === undefined ? browserNames : [browserShard];
for (const browserName of executionBrowsers) {
  const browserCases = selected.filter(row => row.browser === browserName);
  const layoutsForBrowser = live ? requestedLayouts.filter(variant =>
    browserCases.some(row => row.variant?.id === variant.id && row.variant.pointer === variant.pointer)) : requestedLayouts;
  const tasksForBrowser = live ? requestedTasks.filter(id => browserCases.some(row => row.idCode === id)) : requestedTasks;
  const identityFor = (id,variant) => browserCases.find(row => row.idCode === id &&
    (variant ? row.variant?.id === variant.id && row.variant.pointer === variant.pointer : !row.variant));
  const browser = await launchBrowser(browserName,{software:true});
  if (!browser) {
    for (const plan of browserCases.filter(row => row.variant || tasksForBrowser.includes(row.idCode))) {
      records.set(plan.id,{...plan,status:'unavailable',reason:'Browser launch unavailable'});
    }
    continue;
  }
  const version = browser.version();
  let coarseBrowser;
  let fetched;
  try {
    if (fullCandidate && version !== versions[browserName]) {
      throw new Error(browserName+' '+version+' differs from trusted version '+versions[browserName]);
    }
    if (live) {
      const witnessPage = await browser.newPage();
      try {
        const fetchedDigest = async path => {
          const response = await witnessPage.request.get(new URL(path,base).href,{maxRedirects:0});
          assert.equal(response.status(),200);
          const digest = sha256(await response.body());
          await response.dispose();
          return digest;
        };
        fetched = {contentManifestSha256:await fetchedDigest('content-manifest.json'),
          releaseManifestSha256:await fetchedDigest('release-manifest.json')};
        assert.deepEqual(fetched,{contentManifestSha256:ids.contentManifestSha256,releaseManifestSha256:ids.releaseManifestSha256});
      } finally {await witnessPage.close();}
    }
    async function run(plan,page,action,{delegated=false}={}) {
      const issues = [];
      const onError = error => issues.push(error.message);
      const onConsole = message => {
        if (message.type() === 'error' && !/Failed to load resource|HTTP 50[03]/.test(message.text())) issues.push(message.text());
      };
      page.on('pageerror',onError);
      page.on('console',onConsole);
      const time = performance.now();
      let result;
      try {
        // The hosted software runner can take longer to start an auxiliary
        // browser context. The per-action assertions remain the same.
        const hostedBudgets = {L05:70000,T07:100000};
        const budget = delegated ? (hostedCandidate && plan.idCode === 'T10' ? 240000 : 120000) :
          hostedCandidate ? (hostedBudgets[plan.idCode] ?? (plan.variant ? 25000 : 55000)) : 25000;
        const observed = await timed(action,budget);
        assert.deepEqual(issues,[]);
        result = observed?.unavailable ? {status:'unavailable',steps:observed.steps,reason:observed.unavailable} : {
          status:'pass',steps:observed?.steps ?? observed,counts:observed?.counts,scope:observed?.scope ?? 'browser-functional',
        };
      } catch (error) {
        result = {status:'fail',reason:error.message};
      } finally {
        page.off('pageerror',onError);
        page.off('console',onConsole);
      }
      const record = {...plan,...result,browserVersion:version,...ids,expectedManifestSha256,...shardBinding,
        ...(live ? {phase,shard:values['case-shard'],attempt:1,fetched} : {}),
        elapsedMs:Math.round(performance.now()-time),issues};
      if (values.screenshots && !page.isClosed()) {
        const file = plan.id.replaceAll(':','-')+'.png';
        try {await page.screenshot({path:resolve(artifactDir,file),timeout:4000});record.screenshot=file;} catch {}
      }
      records.set(plan.id,record);
      const file = plan.id.replaceAll(':','-')+'.json';
      const digest = await put(file,record);
      caseFiles.push({id:plan.id,browser:plan.browser,browserVersion:version,file,sha256:digest});
      console.log(record.status.toUpperCase() + ' ' + plan.id + (record.reason ? ' · ' + record.reason : ''));
      return result;
    }

    if (browserName === 'firefox' && process.env.EXPERIENCE_STABLE === '1' &&
        (!live || tasksForBrowser.includes('T07') || layoutsForBrowser.some(variant => variant.pointer === 'touch'))) {
      coarseBrowser = await launchStableBrowser('firefox',{software:true,coarse:true});
      assert.equal(coarseBrowser.version(),version,'Firefox coarse profile browser differs');
    }
    if (browserName === 'firefox' && fullCandidate && !live && process.env.TERRAIN_FIREFOX_WARP === '1') {
      for (const [runner,hasTouch] of [[browser,false],[coarseBrowser,true]]) {
        const page = await runner.newPage({viewport:{width:1440,height:900},hasTouch});
        try {
          await page.goto(base.href);
          await settled(page);
        } catch (error) {
          const state = await page.evaluate(() => {
            const app = window.tilepipe;
            const renderer = app?.renderer?.getContext();
            const debug = renderer?.getExtension('WEBGL_debug_renderer_info');
            return {surface:app?.frameSurface?.id,renderer:debug && renderer.getParameter(debug.UNMASKED_RENDERER_WEBGL),
              context:app?.workbench?.getState()?.contextRequest?.status};
          }).catch(() => null);
          throw new Error(`Firefox WARP candidate failed to settle (${hasTouch?'touch':'fine'}): ${JSON.stringify(state)}`,{cause:error});
        } finally {await page.close();}
      }
    }
    for (const variant of layoutsForBrowser) {
      const runner = variant.pointer === 'touch' && coarseBrowser ? coarseBrowser : browser;
      const page = await runner.newPage({viewport:{width:variant.viewport[0],height:variant.viewport[1]},
        hasTouch:variant.pointer==='touch',reducedMotion:'reduce'});
      const plan = id => identityFor(id,variant);
      try {
        await layoutCases(page,base,config,variant,(id,operation) => run(plan(id),page,operation));
      } catch (error) {
        for (const id of LAYOUT_IDS) if (!records.has(plan(id).id)) {
          await run(plan(id),page,() => {throw error;});
        }
      } finally {await page.close();}
    }
    for (const id of tasksForBrowser) {
      const page = await browser.newPage({viewport:{width:1440,height:900},reducedMotion:'reduce'});
      const nativeFirefoxResize = browserName === 'firefox' && process.env.EXPERIENCE_STABLE === '1' && ['P03','P04'].includes(id);
      const touchPage = () => (coarseBrowser ?? browser).newPage({
        viewport:{width:390,height:844},hasTouch:true,reducedMotion:'reduce',
      });
      const taskMode = fullCandidate && !values.fixture ? values.mode : 'fixture';
      let action = nativeFirefoxResize ? () => firefoxResizeTask(page,id) : taskFunctions(page,base,config,{frozenOnly,touchPage,mode:taskMode})[id];
      if (live && id === 'T13') action = async () => {
        await checkLiveStatus(page,base,{...ids,aoi:config.aoi});
        return {steps:['read the live deployment and verified pointer','observe the actual previous and viewed releases',
          'fault only the attempt endpoint before and after a successful actual fetch'],
          scope:'Actual immutable and deployment identities with a controlled outage of the attempt endpoint alone'};
      };
      const plan = identityFor(id);
      try {
        await run(plan,page,action ?? (() => reuseCheckedCase(browserName,id)),{delegated:!action});
      } finally {await page.close();}
    }
  } finally {
    await coarseBrowser?.close();
    await browser.close();
  }
}

const missing = selected.filter(plan => !records.has(plan.id)).map(plan => plan.id);
const failures = [...records.values()].filter(record => record.status !== 'pass');
const accepted = fullCandidate && missing.length === 0 && failures.length === 0 && caseFiles.length === selected.length;
if (accepted) {
  const after = await inspectCandidate(values.candidate,base,{expectedManifestSha:binding.manifestSha,expectedSourceCommit,requiredRuntime:runtime});
  if (live) assert.deepEqual(await liveSelection(after,base,liveScope),liveIdentity);
  if (browserShard !== undefined) await verifyShardRelease(after);
}
await put('summary.json',{schema:1,phase,story:'W10E.3',candidateContentId:ids.contentId,
  contentManifestSha256:ids.contentManifestSha256,sourceCommit:ids.sourceCommit,expectedManifestSha256,...shardBinding,
  ...(live ? {...liveIdentity,shard:values['case-shard']} : {}),
  browserVersions:versions ?? null,expected:selected.length,recorded:records.size,accepted,missing,failures,cases:caseFiles});
console.log(JSON.stringify({expected:selected.length,recorded:records.size,accepted,missing:missing.length,
  failed:failures.filter(record => record.status === 'fail').length,
  unavailable:failures.filter(record => record.status === 'unavailable').length}));
process.exitCode = accepted ? 0 : 1;
