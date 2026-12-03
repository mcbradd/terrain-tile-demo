import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdir,writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {parseArgs} from 'node:util';
import {launchBrowser} from './verification_browser.mjs';
import {layoutCases,PLANNED_VIEWPORTS,TASK_IDS,taskFunctions,TRANSITION_IDS} from './experience_tasks.mjs';

const {values} = parseArgs({options:{
  'base-url':{type:'string',default:'http://127.0.0.1:8293/'},
  browsers:{type:'string',default:'chrome,edge,firefox'},
  mode:{type:'string',default:'candidate'},
  out:{type:'string',default:'build/audit/experience/candidate'},
  story:{type:'string',default:'W10E.3'},
  sample:{type:'boolean'}, list:{type:'boolean'}, screenshots:{type:'boolean'},
}});
if (values.mode !== 'candidate' || values.story !== 'W10E.3') {
  throw new Error('This entry runs the W10E.3 candidate task matrix. Use dedicated live, fixture and performance checks for those phases.');
}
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
const expected = matrix(['chrome','edge','firefox'],layouts);
if (values.list) {
  console.log(JSON.stringify({schema:1,phase:'candidate',story:'W10E.3',cases:expected},null,2));
  process.exit(0);
}

const artifactDir = resolve(values.out);
await mkdir(artifactDir,{recursive:true});
const put = (file,value) => writeFile(resolve(artifactDir,file),JSON.stringify(value,null,2)+'\n');
await put('expected.json',{schema:1,phase:'candidate',story:'W10E.3',cases:expected});
const config = await fetch(new URL('config.json',base)).then(response => {
  if (!response.ok) throw new Error('Candidate config unavailable');
  return response.json();
});
const identity = await fetch(new URL('content-manifest.json',base)).then(async response =>
  response.ok ? (await response.json()).content_id : null).catch(() => null);
const exactContent = /^[a-f0-9]{64}$/.test(identity ?? '') ? identity : null;
const records = new Map();
const requestedLayouts = values.sample ? layouts.filter(({id}) => ['1024x768','320x568','844x390'].includes(id)) : layouts;
const requestedTasks = values.sample ? ['T01','T02','T03','T04','T05','T06','T07','T09','T11','P01','P02','P03','P04'] :
  [...TASK_IDS,...TRANSITION_IDS];

function reuseCheckedCase(browser,id) {
  const checks = id === 'T10' ? ['production_analysis_check.mjs','production_streaming_check.mjs'] :
    id === 'T14' ? ['production_benchmark_check.mjs'] : ['production_xr_check.mjs'];
  const scope = id === 'T10' ? 'browser-functional' : id === 'T14' ? 'visitor-local functional capture' :
    'simulated XR and real software WebGL framebuffer';
  const steps = checks.map(check => {
    const run = spawnSync(process.execPath,[resolve('tests',check),base.href],{
      env:{...process.env,EXPERIENCE_BROWSER:browser},encoding:'utf8',timeout:id === 'T14' ? 110000 : 60000,
    });
    if (run.status !== 0) throw new Error((run.stderr || run.stdout || String(run.error)).trim());
    return run.stdout.trim();
  });
  return {steps,scope};
}

async function timed(action,timeout = 25000) {
  let timer;
  try {
    return await Promise.race([action(),new Promise((_,reject) => {
      timer = setTimeout(() => reject(new Error('Case exceeded its time limit')),timeout);
    })]);
  } finally {clearTimeout(timer);}
}

for (const browserName of browserNames) {
  const browser = await launchBrowser(browserName,{software:true});
  if (!browser) {
    for (const plan of matrix([browserName],requestedLayouts)) records.set(plan.id,{...plan,status:'unavailable',reason:'Browser launch unavailable'});
    continue;
  }
  const version = browser.version();
  try {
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
      const record = {...plan,...result,browserVersion:version,contentId:exactContent,elapsedMs:Math.round(performance.now()-time),issues};
      if (values.screenshots && !page.isClosed()) {
        const file = plan.id.replaceAll(':','-')+'.png';
        try {await page.screenshot({path:resolve(artifactDir,file),timeout:4000});record.screenshot=file;} catch {}
      }
      records.set(plan.id,record);
      await put(plan.id.replaceAll(':','-')+'.json',record);
      console.log(record.status.toUpperCase() + ' ' + plan.id + (record.reason ? ' · ' + record.reason : ''));
      return result;
    }

    for (const variant of requestedLayouts) {
      const page = await browser.newPage({viewport:{width:variant.viewport[0],height:variant.viewport[1]},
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
      const action = taskFunctions(page,base,config)[id];
      const plan = {id:'W10E.3:' + id + ':' + browserName,browser:browserName,idCode:id};
      try {
        await run(plan,page,action ?? (() => reuseCheckedCase(browserName,id)));
      } finally {await page.close();}
    }
  } finally {await browser.close();}
}

const missing = expected.filter(plan => !records.has(plan.id)).map(plan => plan.id);
const failures = [...records.values()].filter(record => record.status !== 'pass');
const accepted = exactContent !== null && missing.length === 0 && failures.length === 0;
await put('summary.json',{schema:1,phase:'candidate',story:'W10E.3',candidateContentId:exactContent,
  expected:expected.length,recorded:records.size,accepted,missing,failures});
console.log(JSON.stringify({expected:expected.length,recorded:records.size,accepted,missing:missing.length,
  failed:failures.filter(record => record.status === 'fail').length,
  unavailable:failures.filter(record => record.status === 'unavailable').length}));
process.exitCode = accepted ? 0 : 1;
