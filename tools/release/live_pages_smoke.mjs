// Exercise the actual Pages project routes and the delivered Unity player.
import assert from 'node:assert/strict';
import {readFile,realpath,stat,writeFile} from 'node:fs/promises';
import {basename,dirname,resolve,relative,isAbsolute,sep} from 'node:path';
import {pathToFileURL} from 'node:url';
import {parseArgs} from 'node:util';
import {chromium} from 'playwright';
import {captureUnityCanvas,selectUnityFrame,waitForUnityFrame} from '../../integrations/unity/tools/presentation.mjs';
import {deviceEvidence,displayEvidence,qualifyReference} from '../capture/performance/reference_environment.mjs';
import {inspectCandidate,projectBase,sha256} from './experience_identity.mjs';
import {launchStableBrowser,STABLE_BROWSERS} from './stable_browser.mjs';

const AOIS=['anza_borrego_01','st_helens_01'];
const HERO='ent_generator_portable_a';
const PLAYER=['unity/index.html','unity/Build/web.loader.js','unity/Build/web.framework.js','unity/Build/web.data','unity/Build/web.wasm'];
const BOOT_FILES=PLAYER.slice(1);
const unityFile=pathname=>pathname.includes('/unity/Build/');
const movie=pathname=>pathname.endsWith('/media/walkthrough.mp4');
const scriptMimes=new Set(['application/javascript','text/javascript']);

function captureTraffic(page,base) {
  const requests=[],errors=[];
  page.on('request',request=>{
    const url=new URL(request.url());
    if(!['http:','https:'].includes(url.protocol))return;
    requests.push(request);
    if(url.origin!==base.origin||!url.pathname.startsWith(base.pathname)) errors.push('cross-origin public route or asset');
  });
  page.on('pageerror',()=>errors.push('public route reported a browser exception'));
  page.on('response',response=>{
    if(response.status()>=400&&!new URL(response.url()).pathname.includes('/status/'))
      errors.push(`public route HTTP ${response.status()}: ${new URL(response.url()).pathname}`);
  });
  return {requests,errors};
}

const settled=(page,aoi,profile)=>page.waitForFunction(({aoi,profile})=>{
  const view=window.tilepipe;
  return view?.coverage==='settled'&&view.tile.tile_id===aoi&&view.profile===profile;
},{aoi,profile},{timeout:45000});

async function viewerRoutes(page,base,traffic,identity) {
  const routeProof=[];
  for(const aoi of AOIS) {
    const pageUrl=new URL(base);pageUrl.searchParams.set('aoi',aoi);pageUrl.searchParams.set('profile','workstation');
    const response=await page.goto(pageUrl.href);
    assert.equal(response.status(),200);
    await settled(page,aoi,'workstation');
    await page.getByRole('button',{name:'Evidence',exact:true}).click();
    const linked=page.getByRole('link',{name:'Full report',exact:true});
    await linked.waitFor();
    const report=new URL(await linked.getAttribute('href'),base);
    assert.equal(report.pathname,base.pathname+`report/technical-${aoi}.html`);
    assert.equal(report.searchParams.get('aoi'),aoi);
    assert.equal(report.searchParams.get('profile'),'workstation');
    const checks=await page.request.get(report.href,{maxRedirects:0});
    assert.equal(checks.status(),200);
    assert((await checks.body()).equals(await identity.read(report.pathname.slice(base.pathname.length))));
    const unityLink=page.getByRole('link',{name:/^Unity companion/});
    const companion=new URL(await unityLink.getAttribute('href'),base);
    assert.equal(companion.origin,base.origin);
    assert.equal(companion.pathname,base.pathname+'unity/');
    routeProof.push({aoi,report:report.pathname,reportStatus:checks.status(),linkedUnity:true});
  }
  const operations=[];
  for(const name of ['Asset revision history','Perforce workflow']) {
    const section=page.locator(name==='Perforce workflow'?'#perforce-workflow':'#asset-revision-history');
    await section.waitFor();
    const link=section.getByRole('link').first();
    const path=new URL(await link.getAttribute('href'),base);
    assert.equal(path.origin,base.origin);
    assert(path.pathname.startsWith(base.pathname+'data/asset-evidence/'));
    const result=await page.request.get(path.href,{maxRedirects:0});
    assert.equal(result.status(),200);
    const bytes=await result.body();
    assert(bytes.equals(await identity.read(path.pathname.slice(base.pathname.length))));
    assert.match(JSON.parse(bytes).kind,/^recorded-(?:asset-lifecycle|perforce)-step$/);
    operations.push({name,path:path.pathname,sha256:sha256(bytes)});
  }
  await page.getByRole('button',{name:'Assets',exact:true}).click();
  await page.getByRole('button',{name:'Inspect Portable generator',exact:true}).click();
  await page.getByRole('tab',{name:'Evidence',exact:true}).click();
  const fixture=page.getByRole('button',{name:'Run validation',exact:true});
  await fixture.click();
  const ruleResult=page.getByRole('status',{name:'Portable validation result'});
  const timing=/Rule evaluation · \d+\.\d{2} ms \(download excluded\)/;
  await ruleResult.getByText('Fixture failed',{exact:true}).waitFor();
  await ruleResult.getByText(/401 \/ 400/).waitFor();
  await ruleResult.getByText(timing).waitFor();
  await page.getByRole('button',{name:'Use corrected fixture',exact:true}).click();
  await ruleResult.getByText('Fixture passed',{exact:true}).waitFor();
  await ruleResult.getByText(/400 \/ 400/).waitFor();
  await ruleResult.getByText(timing).waitFor();
  await ruleResult.getByText('Before 401 triangles · After 400 triangles',{exact:true}).waitFor();
  assert.equal(traffic.requests.filter(req=>unityFile(new URL(req.url()).pathname)).length,0);
  assert.equal(traffic.requests.filter(req=>movie(new URL(req.url()).pathname)).length,0);
  return {routes:routeProof,operations,portableRule:{failure:401,corrected:400},defaultUnityRequests:0,defaultVideoRequests:0};
}

export function verifyUnityHardware(reference,observed) {
  const qualified=qualifyReference({device:observed.hardware,displays:observed.displays,observed},
    {viewport:reference.viewport,drawingBuffer:{}});
  assert.ok(qualified.hardware&&qualified.viewport&&qualified.foreground&&observed.renderer===reference.renderer,
    'Live Unity requires the planned active reference GPU, viewport and foreground');
}

async function unityHardware(page,hardware,displays,reference) {
  const observed=await page.evaluate(()=>{
    const gl=document.querySelector('#unity')?.getContext('webgl2');
    const info=gl?.getExtension('WEBGL_debug_renderer_info');
    return {renderer:info?gl.getParameter(info.UNMASKED_RENDERER_WEBGL):null,
      rendererSource:info?'unmasked-webgl':null,visibility:document.visibilityState,hasFocus:document.hasFocus(),
      width:innerWidth,height:innerHeight,dpr:devicePixelRatio};
  });
  const result={...observed,hardware,displays};
  verifyUnityHardware(reference,result);
  return result;
}

async function unity(page,base,identity,name,transport,reference) {
  let cdp;
  const browserResponses=new Map();
  if(name==='chrome') {
    cdp=await page.context().newCDPSession(page);
    await cdp.send('Network.enable',reference?{maxTotalBufferSize:128*1024*1024,maxResourceBufferSize:64*1024*1024}:{});
    if(reference) cdp.on('Network.responseReceived',({requestId,response})=>{
      if(unityFile(new URL(response.url).pathname)) browserResponses.set(response.url,requestId);
    });
    await cdp.send('Network.setCacheDisabled',{cacheDisabled:true});
    await cdp.send('Network.emulateNetworkConditions',{offline:false,latency:100,downloadThroughput:2_500_000,uploadThroughput:2_500_000});
  }
  const expectedSizes=new Map();
  for(const file of PLAYER)expectedSizes.set(file,(await stat(resolve(identity.root,...file.split('/')))).size);
  const fullBytes=[...expectedSizes.values()].reduce((sum,value)=>sum+value,0);
  assert(fullBytes<=64*1024*1024);
  const address=new URL('unity/',base);
  address.searchParams.set('aoi',AOIS[0]);address.searchParams.set('profile','mobile_ar');address.searchParams.set('item',HERO);
  address.searchParams.set('return','report/');
  const response=await page.goto(address.href);
  assert.equal(response.status(),200);
  let entry;
  if(reference) {
    const digest=sha256(await response.body());
    assert.equal(digest,sha256(await identity.runtime(PLAYER[0])));
    const mime=(await response.allHeaders())['content-type']?.split(';',1)[0];
    assert.equal(mime,'text/html');
    entry={path:PLAYER[0],sha256:digest,mime,encodedBytes:(await response.request().sizes()).responseBodySize};
    await page.bringToFront();
  }
  assert.equal(Number(await page.locator('main').getAttribute('data-player-bytes')),fullBytes);
  const defaultBuildRequests=transport.requests.filter(req=>unityFile(new URL(req.url()).pathname)).length;
  assert.equal(defaultBuildRequests,0);
  const started=performance.now();
  await page.getByRole('button',{name:'Load Unity',exact:true}).click();
  const firstFrame=await waitForUnityFrame(page,{aoi:AOIS[0],view:'workbench',material:'terrain'});
  const {capturedAt,proof:firstFrameProof}=await captureUnityCanvas(page,firstFrame);
  const firstInteractiveMs=Math.round(capturedAt-started);
  assert(firstInteractiveMs<=60000);
  const hardware=reference?await deviceEvidence(page.context().browser()):null;
  const displays=reference?await displayEvidence():null;
  const startedOn=reference?await unityHardware(page,hardware,displays,reference):null;
  const parity=JSON.parse(await page.locator('html[data-unity-parity]').getAttribute('data-unity-parity'));
  assert(parity.passed&&parity.linearChannels===64&&parity.packedSamples===4&&parity.maxLinearError<=1/255);
  const initialRequests=transport.requests.filter(req=>unityFile(new URL(req.url()).pathname)).length;
  const switchFrames=[];
  for(const [method,value,aoi,material] of [
    ['SelectMaterial','class',AOIS[0],'class'], ['SelectAoi',AOIS[1],AOIS[1],'class'],
    ['SelectMaterial','terrain',AOIS[1],'terrain'],
  ]) {
    const frame=await selectUnityFrame(page,method,value,{aoi,material,view:'workbench'});
    switchFrames.push((await captureUnityCanvas(page,frame)).proof);
  }
  const comparisonFrames=[];
  if(reference) {
    for(const comparison of ['studio','workbench']) {
      const frame=await selectUnityFrame(page,'SelectComparison',comparison,{aoi:AOIS[1],view:comparison,material:'terrain'});
      comparisonFrames.push((await captureUnityCanvas(page,frame)).proof);
    }
  }
  const switchedOn=reference?await unityHardware(page,hardware,displays,reference):null;
  const builds=transport.requests.filter(req=>unityFile(new URL(req.url()).pathname));
  assert.deepEqual(builds.map(req=>new URL(req.url()).pathname.slice(base.pathname.length)).sort(),[...BOOT_FILES].sort());
  const files=await Promise.all(builds.map(async req=>{
    const path=new URL(req.url()).pathname.slice(base.pathname.length), delivered=await req.response();
    assert(delivered&&delivered.ok());
    const contentType=(await delivered.allHeaders())['content-type']?.split(';',1)[0];
    assert(path.endsWith('.wasm')?contentType==='application/wasm':path.endsWith('.data')?
      contentType==='application/octet-stream':scriptMimes.has(contentType));
    // Browser devtools may evict the large data body. Read it independently from the
    // exact hosted path against the frozen bytes while retaining actual browser MIME/transfer.
    const observed=await identity.runtime(path);
    const digest=sha256(observed);
    if(reference) {
      const requestId=browserResponses.get(req.url());
      assert.ok(requestId,'No actual browser response for '+path);
      const {body,base64Encoded}=await cdp.send('Network.getResponseBody',{requestId});
      assert.equal(sha256(Buffer.from(body,base64Encoded?'base64':'utf8')),digest,'Different actual browser bytes for '+path);
    }
    return {path,encodedBytes:(await req.sizes()).responseBodySize,sha256:digest,mime:contentType,
      identityScope:reference?'actual browser and independent exact same-origin response':'independent exact same-origin response'};
  }));
  const instrumentedEncodedBytes=files.reduce((sum,item)=>sum+item.encodedBytes,0)+(await response.request().sizes()).responseBodySize;
  assert(instrumentedEncodedBytes>0&&instrumentedEncodedBytes<=64*1024*1024);
  assert.equal(initialRequests,builds.length);
  const back=page.locator('#back');
  const target=new URL(await back.getAttribute('href'),base);
  assert.equal(target.pathname,base.pathname+'report/');
  for(const key of ['aoi','profile','item'])assert.equal(target.searchParams.get(key),address.searchParams.get(key));
  if(cdp){await cdp.send('Network.emulateNetworkConditions',{offline:false,latency:0,downloadThroughput:-1,uploadThroughput:-1});await cdp.detach();}
  await back.click();
  await page.waitForURL(url=>url.href===target.href);
  await settled(page,AOIS[0],'mobile_ar');
  await page.waitForFunction(hero=>window.tilepipe?.workbench?.getState().selectedItem?.id===hero,HERO);
  await page.getByRole('heading',{name:'Evidence',exact:true}).waitFor();
  return {fullBytes,instrumentedEncodedBytes,startupEncodedBytes:instrumentedEncodedBytes,postSwitchEncodedBytes:0,
    firstInteractiveMs,firstFrameProof,switchFrames,shaping:name==='chrome'?{mbps:20,rttMs:100,cache:'disabled'}:null,
    aois:AOIS,materials:['class','terrain'],files,parity,returnContext:true,
    ...(reference?{entry,startedOn,switchedOn,defaultBuildRequests,postSwitchBuildRequests:builds.length-initialRequests,
      comparisons:['studio','workbench'],comparisonFrames}:{})};
}

async function forcedFallback(browser,base) {
  const context=await browser.newContext({viewport:{width:1280,height:760}});
  const page=await context.newPage();
  try{
    const from={aoi:AOIS[1],profile:'mobile_ar',item:HERO};
    const origin=new URL('?'+new URLSearchParams(from),base);
    const pose=()=>page.evaluate(()=>window.tilepipe.camera.position.toArray());
    const checkContext=(address,path)=>{
      const link=new URL(address,base);
      assert.equal(link.origin,base.origin);assert.equal(link.pathname,base.pathname+path);
      for(const [key,value] of Object.entries(from))assert.equal(link.searchParams.get(key),value);
    };
    let buildRequests=0;
    context.on('request',request=>{if(unityFile(new URL(request.url()).pathname))buildRequests+=1;});
    await context.route('**/unity/Build/web.loader.js',route=>route.abort());
    await page.goto(origin.href);
    await settled(page,from.aoi,from.profile);
    await page.waitForFunction(hero=>window.tilepipe?.workbench?.getState().selectedItem?.id===hero,HERO);
    await page.locator('canvas#view').focus();
    for(let step=0;step<30;step+=1)await page.keyboard.press('+');
    const warning=page.getByRole('button',{name:/Quality warning/});
    await warning.waitFor();
    const initialPose=await pose();
    await warning.click();
    const [player]=await Promise.all([page.waitForEvent('popup'),page.getByRole('link',{name:/^Unity companion/}).click()]);
    await player.getByRole('heading',{name:'Unity terrain companion',exact:true}).waitFor();
    checkContext(player.url(),'unity/');
    assert.equal(buildRequests,0);
    await player.getByRole('button',{name:'Load Unity',exact:true}).click();
    await player.getByRole('button',{name:'Retry Unity',exact:true}).waitFor({timeout:40000});
    assert(buildRequests>0);
    for(const [selector,path] of [['#recording','walkthrough/'],['#evidence','report/'],['#back','report/']])
      checkContext(await player.locator(selector).getAttribute('href'),path);
    await player.locator('#recording').click();
    await player.waitForURL(url=>url.pathname===base.pathname+'walkthrough/');
    checkContext(player.url(),'walkthrough/');
    const back=player.getByRole('link',{name:'Back to evidence',exact:true}).and(player.locator('a[href*="item="]'));
    checkContext(await back.getAttribute('href'),'report/');
    await back.click();
    await player.getByRole('heading',{name:'Evidence',exact:true}).waitFor();
    checkContext(player.url(),'report/');
    await settled(player,from.aoi,from.profile);
    await player.waitForFunction(hero=>window.tilepipe?.workbench?.getState().selectedItem?.id===hero,HERO);
    await player.close();
    await page.getByRole('button',{name:'Scene',exact:true}).click();
    await warning.waitFor();
    assert.deepEqual(await pose(),initialPose);
    assert.equal(await page.evaluate(()=>window.tilepipe.workbench.getState().selectedItem?.id),HERO);
    return {fixture:'forced loader request failure',linkedEntry:true,retry:true,recording:true,returnToEvidence:true,
      originalWarningRetained:true,exactSelectionRetained:true};
  }finally{await context.close();}
}

export async function checkLivePages({candidate,address,manifestSha}) {
  const base=projectBase(address);
  const identity=await inspectCandidate(candidate,base,{expectedManifestSha:manifestSha,requiredRuntime:['index.html','app.js',...PLAYER]});
  const release=JSON.parse((await identity.served('release-manifest.json')).toString());
  assert.match(release.release_id,/^[a-f0-9]{64}$/);
  const matrix=[];
  for(const name of STABLE_BROWSERS) {
    const browser=await launchStableBrowser(name,{software:true});
    try{
      const viewerContext=await browser.newContext({viewport:{width:1440,height:900}});
      const page=await viewerContext.newPage();
      const traffic=captureTraffic(page,base);
      const routes=await viewerRoutes(page,base,traffic,identity);
      assert.deepEqual(traffic.errors,[]);
      await viewerContext.close();
      const playerContext=await browser.newContext({viewport:{width:1280,height:760}});
      const player=await playerContext.newPage();
      const trafficUnity=captureTraffic(player,base);
      const shown=await unity(player,base,identity,name,trafficUnity);
      assert.deepEqual(trafficUnity.errors,[]);
      await playerContext.close();
      matrix.push({name,version:browser.version(),routes,unity:shown,forcedFallback:await forcedFallback(browser,base)});
      console.log(name+' '+browser.version()+' live route and Unity smoke PASS');
    }finally{await browser.close();}
  }
  return {schema:1,status:'pass',content_id:identity.contentId,release_id:release.release_id,source_sha:identity.sourceCommit,
    scope:'same-origin live functional smoke and browser-delivered Unity; reference GPU measurements remain separate',browsers:matrix};
}

const PAGES='https://mcbradd.github.io/terrain-tile-demo/';

async function verifySelection(identity,base,selection) {
  const manifest=await identity.served('release-manifest.json');
  const releaseSha=sha256(manifest);
  assert.equal((await identity.served('release-manifest.sha256')).toString().trim(),releaseSha);
  assert.equal(releaseSha,selection.releaseManifestSha256);
  assert.equal(JSON.parse(manifest).release_id,selection.releaseId);
  assert.equal(identity.contentId,selection.contentId);
  assert.equal(identity.sourceCommit,selection.sourceCommit);
  const response=await fetch(new URL('status/deployed.json',base),{cache:'no-store',redirect:'error',signal:AbortSignal.timeout(15000)});
  assert.equal(response.status,200);
  const deployment=await response.json();
  assert.equal(deployment.version,1);
  assert.equal(deployment.generation,selection.deploymentGeneration);
  assert.equal(deployment.active?.transition,selection.deploymentTransition);
  for(const key of ['contentId','releaseId','sourceCommit','candidateSha256','deploymentCommit'])
    assert.equal(deployment.active[key],selection[key]);
  return releaseSha;
}

export async function checkLiveUnityReference({candidate,address,manifestSha,plan}) {
  const base=projectBase(address);
  assert.equal(base.href,PAGES,'Live Unity hardware proof requires the public Pages origin');
  const {selection,reference}=plan;
  assert.equal(plan.schema,1);
  assert.equal(selection.contentManifestSha256,manifestSha);
  const identity=await inspectCandidate(candidate,base,{expectedManifestSha:manifestSha,requiredRuntime:PLAYER});
  await verifySelection(identity,base,selection);
  const browser=await chromium.launch({channel:'chrome',headless:false,timeout:20000,args:['--disable-software-rasterizer']});
  let player;
  try {
    assert.equal(browser.version(),reference.browserVersion,'Live reference Chrome differs from the trusted browser policy');
    const page=await browser.newPage({viewport:{width:reference.viewport.width,height:reference.viewport.height},deviceScaleFactor:1});
    const traffic=captureTraffic(page,base);
    player=await unity(page,base,identity,'chrome',traffic,reference);
    assert.deepEqual(traffic.errors,[]);
  } finally {await browser.close();}
  await verifySelection(identity,base,selection);
  return {schema:1,status:'pass',phase:'live',baseUrl:base.href,selection,
    reference:{device:reference.device,browser:'Chrome',version:reference.browserVersion},player};
}

async function main() {
  const {values}=parseArgs({options:{candidate:{type:'string'},'base-url':{type:'string'},'content-manifest-sha256':{type:'string'},
    'reference-plan':{type:'string'},out:{type:'string'}}});
  if(!values.candidate||!values['base-url']||!values.out||!/^[a-f0-9]{64}$/.test(values['content-manifest-sha256']??''))
    throw new Error('Supply --candidate, --base-url, --content-manifest-sha256 and --out');
  const requested=resolve(values.out),output=resolve(await realpath(dirname(requested)),basename(requested));
  const inside=relative(await realpath(values.candidate),output);
  if(!inside||!isAbsolute(inside)&&inside!=='..'&&!inside.startsWith('..'+sep))throw new Error('Live proof must remain outside the candidate');
  const input={candidate:values.candidate,address:values['base-url'],manifestSha:values['content-manifest-sha256']};
  const plan=values['reference-plan']?await readFile(values['reference-plan']):null;
  const proof=plan ? {...await checkLiveUnityReference({...input,plan:JSON.parse(plan)}),planSha256:sha256(plan)} : await checkLivePages(input);
  await writeFile(output,JSON.stringify(proof,null,2)+'\n',{flag:'wx'});
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)await main();
