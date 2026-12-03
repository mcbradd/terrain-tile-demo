import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdir,readFile,realpath,writeFile} from 'node:fs/promises';
import {isAbsolute,relative,resolve,sep} from 'node:path';
import {parseArgs} from 'node:util';
import {launchBrowser} from './verification_browser.mjs';
import {digest,inspectCandidate,projectBase,sha256} from '../tools/release/experience_identity.mjs';
import {launchStableBrowser,STABLE_BROWSERS} from '../tools/release/stable_browser.mjs';
import {layoutCases,PLANNED_VIEWPORTS,TASK_IDS,taskFunctions,TRANSITION_IDS} from './experience_tasks.mjs';

const {values} = parseArgs({options:{
  'base-url':{type:'string',default:'http://127.0.0.1:8293/'},
  browsers:{type:'string',default:'chrome,edge,firefox'},
  mode:{type:'string',default:'candidate'},
  out:{type:'string',default:'build/audit/experience/candidate'},
  story:{type:'string',default:'W10E.3'},
  sample:{type:'boolean'},list:{type:'boolean'},screenshots:{type:'boolean'},
  candidate:{type:'string'},'content-manifest-sha256':{type:'string'},'source-sha':{type:'string'},'browser-versions':{type:'string'},
}});
const frozenOnly = values.mode === 'frozen-runtime';
if ((!frozenOnly && values.mode !== 'candidate') || values.story !== 'W10E.3') {
  throw new Error('Select the frozen-runtime subset or the full W10E.3 candidate matrix.');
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
const expected = matrix(STABLE_BROWSERS,layouts).filter(row => !frozenOnly || CORE_TASKS.includes(row.idCode));
const inventory = {schema:1,phase:values.mode,story:'W10E.3',cases:expected};
if (values.list) {
  console.log(JSON.stringify(inventory,null,2));
  process.exit(0);
}

const artifactDir = resolve(values.out);
const fullCandidate = values.candidate !== undefined;
const runtime = ['index.html','app.js','workbench.css','library/index.html','report/index.html',
  ...(!frozenOnly ? ['walkthrough/index.html','unity/index.html'] : [])];
const expectedSourceCommit = frozenOnly ? values['source-sha'] : undefined;
if (frozenOnly && (!fullCandidate || !/^[a-f0-9]{40}$/.test(expectedSourceCommit ?? ''))) {
  throw new Error('Frozen-runtime tasks need --candidate and the authenticated --source-sha');
}
let binding;
let versions;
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
const ids = {contentId:binding?.contentId ?? null,contentManifestSha256:binding?.manifestSha ?? null,sourceCommit:binding?.sourceCommit ?? null};
const expectedManifestSha256 = await put('expected.json',{...inventory,...ids,browserVersions:versions ?? null});
const config = binding?.config ?? await fetch(new URL('config.json',base)).then(response => {
  if (!response.ok) throw new Error('Candidate config unavailable');
  return response.json();
});
if (fullCandidate) await Promise.all(Object.keys(config.aois).map(aoi => binding.runtime('report/'+aoi+'/index.html')));
const records = new Map();
const requestedLayouts = frozenOnly ? [] : values.sample ? layouts.filter(({id}) => ['1024x768','320x568','844x390'].includes(id)) : layouts;
const requestedTasks = frozenOnly ? CORE_TASKS : values.sample ? ['T01','T02','T03','T04','T05','T06','T07','T09','T11','P01','P02','P03','P04'] :
  [...TASK_IDS,...TRANSITION_IDS];

function reuseCheckedCase(browser,id) {
  const checks = id === 'T10' ? ['production_analysis_check.mjs','production_streaming_check.mjs'] :
    id === 'T14' ? ['production_benchmark_check.mjs'] : id === 'T13' ? ['production_release_status_check.mjs'] :
      ['production_xr_check.mjs'];
  const scope = id === 'T10' ? 'browser-functional' : id === 'T14' ? 'visitor-local functional capture' :
    id === 'T13' ? 'isolated deployment pointer transitions exercised through candidate UI' :
      'simulated XR and real software WebGL framebuffer';
  const steps = checks.map(check => {
    const run = spawnSync(process.execPath,[resolve('tests',check),base.href],{
      env:{...process.env,EXPERIENCE_BROWSER:browser,EXPERIENCE_STABLE:fullCandidate?'1':'0'},encoding:'utf8',timeout:id === 'T14' ? 110000 : 60000,
    });
    if (run.status !== 0) throw new Error((run.stderr || run.stdout || String(run.error)).trim());
    return run.stdout.trim();
  });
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
  const steps = await taskFunctions(frame,base,config,{resize})[id]();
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
for (const browserName of browserNames) {
  const browser = await launchBrowser(browserName,{software:true});
  if (!browser) {
    for (const plan of matrix([browserName],requestedLayouts).filter(row => row.variant || requestedTasks.includes(row.idCode))) {
      records.set(plan.id,{...plan,status:'unavailable',reason:'Browser launch unavailable'});
    }
    continue;
  }
  const version = browser.version();
  let coarseBrowser;
  try {
    if (fullCandidate && version !== versions[browserName]) {
      throw new Error(browserName+' '+version+' differs from trusted version '+versions[browserName]);
    }
    async function run(plan,page,action) {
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
        const observed = await timed(action);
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
      const record = {...plan,...result,browserVersion:version,...ids,expectedManifestSha256,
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

    if (browserName === 'firefox' && process.env.EXPERIENCE_STABLE === '1') {
      coarseBrowser = await launchStableBrowser('firefox',{software:true,coarse:true});
      assert.equal(coarseBrowser.version(),version,'Firefox coarse profile browser differs');
    }
    for (const variant of requestedLayouts) {
      const runner = variant.pointer === 'touch' && coarseBrowser ? coarseBrowser : browser;
      const page = await runner.newPage({viewport:{width:variant.viewport[0],height:variant.viewport[1]},
        hasTouch:variant.pointer==='touch',reducedMotion:'reduce'});
      const plan = id => ({id:'W10E.3:' + id + ':' + browserName + ':' + variant.id + ':' + variant.pointer,
        browser:browserName,idCode:id,variant});
      try {
        await layoutCases(page,base,config,variant,(id,operation) => run(plan(id),page,operation));
      } catch (error) {
        for (const id of LAYOUT_IDS) if (!records.has(plan(id).id)) {
          await run(plan(id),page,() => {throw error;});
        }
      } finally {await page.close();}
    }
    for (const id of requestedTasks) {
      const page = await browser.newPage({viewport:{width:1440,height:900},reducedMotion:'reduce'});
      const nativeFirefoxResize = browserName === 'firefox' && process.env.EXPERIENCE_STABLE === '1' && ['P03','P04'].includes(id);
      const action = nativeFirefoxResize ? () => firefoxResizeTask(page,id) : taskFunctions(page,base,config,{frozenOnly})[id];
      const plan = {id:'W10E.3:' + id + ':' + browserName,browser:browserName,idCode:id};
      try {
        await run(plan,page,action ?? (() => reuseCheckedCase(browserName,id)));
      } finally {await page.close();}
    }
  } finally {
    await coarseBrowser?.close();
    await browser.close();
  }
}

const missing = expected.filter(plan => !records.has(plan.id)).map(plan => plan.id);
const failures = [...records.values()].filter(record => record.status !== 'pass');
const accepted = fullCandidate && missing.length === 0 && failures.length === 0 && caseFiles.length === expected.length;
if (accepted) {
  await inspectCandidate(values.candidate,base,{expectedManifestSha:binding.manifestSha,expectedSourceCommit,requiredRuntime:runtime});
}
await put('summary.json',{schema:1,phase:values.mode,story:'W10E.3',candidateContentId:ids.contentId,
  contentManifestSha256:ids.contentManifestSha256,sourceCommit:ids.sourceCommit,expectedManifestSha256,
  browserVersions:versions ?? null,expected:expected.length,recorded:records.size,accepted,missing,failures,cases:caseFiles});
console.log(JSON.stringify({expected:expected.length,recorded:records.size,accepted,missing:missing.length,
  failed:failures.filter(record => record.status === 'fail').length,
  unavailable:failures.filter(record => record.status === 'unavailable').length}));
process.exitCode = accepted ? 0 : 1;
