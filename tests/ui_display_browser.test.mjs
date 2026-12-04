import assert from 'node:assert/strict';
import {mkdir, readFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {resolve} from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));

async function capture(page, name) {
  const directory = process.env.UI_DISPLAY_CAPTURE_DIR;
  if (!directory) return;
  await mkdir(directory, {recursive:true});
  await page.screenshot({path:resolve(directory, name),fullPage:true});
}

async function setup(t) {
  const esbuild = await import(process.env.UI_ESBUILD_MODULE ?? 'esbuild');
  const {chromium} = await import(process.env.UI_PLAYWRIGHT_MODULE ?? 'playwright');
  const built = await esbuild.build({bundle:true,write:false,format:'esm',platform:'browser',
    nodePaths:process.env.UI_NODE_MODULES ? [process.env.UI_NODE_MODULES] : [],stdin:{resolveDir:root,contents:`
      import * as THREE from 'three';
      import {drawGalleryTerrain} from './viewer/src/ui/scene/gallery-terrain.js';
      import {createRouteCodec} from './viewer/src/ui/routes.js';
      import {createUiState,createUiReducer} from './viewer/src/ui/state.js';
      import {createDisplayLab,createXrEntryControls,createXrOverlay} from './viewer/src/ui/display/lab.js';
      import {createXrSessionController} from './viewer/src/ui/display/xr-session.js';
      import {createXrPresentation} from './viewer/src/ui/display/xr-presentation.js';
      import {compositePreview,generateDisplayBackdrop,srgbToLinear} from './viewer/src/ui/display/recipes.js';
      import {xrSlateLayout} from './viewer/src/ui/display/xr-slate-layout.js';

      const routes = createRouteCodec({baseUrl:new URL('/',location.href),defaultAoi:'alpha',
        places:{alpha:{profiles:['desktop'],defaultProfile:'desktop'}}});
      const reduce = createUiReducer(routes);
      const getState = () => state;
      let state = createUiState(routes,location.href);
      let lab;
      let entry;
      let session;
      let committedScene;
      let blendRequest = 'opaque';
      let poses = 0;
      let selectCount = 0;
      let presentation;
      let anchors = [];
      const selections = [{id:'survey-pin',origin:'public'}, {id:'water-trace',origin:'public'}];
      const actions = [];
      function dispatch(action) {
        actions.push(action.type);
        state = reduce(state,action);
        lab?.update(state);
        if (action.type === 'focus/request') entry?.focusEntry();
      }
      dispatch({type:'content/commit',generation:1,version:1,aoi:'alpha',contentProfile:'desktop',
        activeSurfaceId:'alpha-test',coverage:'settled',items:selections});
      dispatch({type:'selection/change',item:selections[0]});
      dispatch({type:'input/change',capabilities:{keyboard:true,finePointer:true}});
      const desktopInputs = state.inputCapabilities;
      const overlay = createXrOverlay();
      class FixtureSession extends EventTarget {
        environmentBlendMode = blendRequest;
        domOverlayState = {type:'screen'};
        interactionMode = 'world-space';
        inputSources = [{targetRayMode:'tracked-pointer',targetRaySpace:{}}];
        requestReferenceSpace = async () => new EventTarget();
        async end() { this.dispatchEvent(new Event('end')); }
      }
      const fake = new URL(location.href).searchParams.has('fixture');
      const scene = new THREE.Scene();
      const camera = new THREE.PerspectiveCamera(65,4/3,0.05,20);
      camera.position.y = 1.6;
      camera.updateMatrixWorld();
      const renderer = new THREE.WebGLRenderer({canvas:document.getElementById('spatial'),antialias:true});
      renderer.setSize(480,360,false);
      const box = new THREE.Mesh(new THREE.BoxGeometry(0.88,0.20,0.48),new THREE.MeshBasicMaterial({color:0x62917a}));
      box.position.set(-0.31,1.36,-1.35);
      scene.add(box);
      const xr = fake ? {isSessionSupported:async () => true,requestSession() {
        selectCount += 1;
        session = new FixtureSession();
        return Promise.resolve(session);
      }} : navigator.xr;
      const controller = createXrSessionController({xr,getState,dispatch,desktopInputs:()=>desktopInputs,overlayRoot:overlay.root,
        attach(args) {
          const active = createXrPresentation({...args,scene,getState,dispatch,exit:()=>controller.exit(),overlay:overlay.tools,
            placeTable:anchor=>anchors.push(anchor.viewerPosition.toArray()),
            getMarkers:()=>[{id:'one',label:'Selected survey point',selected:true,anchor:[-0.55,1.56,-1.35]}]});
          args.onCleanup(() => { active.dispose(); presentation = null; });
          presentation = active;
          renderer.setClearColor(args.treatment.blend === 'opaque' ? 0x2e4342 : 0x000000,args.treatment.clearAlpha);
          return {recenter:active.recenter,referenceReset:active.referenceReset};
        }});
      const fixture = document.getElementById('controls');
      entry = createXrEntryControls(controller,{fixture:fake});
      const source = document.getElementById('source');
      source.style.width = '320px';
      source.style.height = '240px';
      drawGalleryTerrain(source,{aoi:'alpha',mode:'terrain',overlays:{contours:true}});
      const src = source.getContext('2d').getImageData(0,0,source.width,source.height);
      const view = document.getElementById('preview');
      view.width = source.width;
      view.height = source.height;
      const context = view.getContext('2d');
      const transfer = Array.from({length:256},(_,v)=>srgbToLinear(v/255));
      committedScene = state.renderedContext;

      function renderPreview(recipe) {
        if (!recipe.recipe) return;
        const backdrop = recipe.backdrop ? generateDisplayBackdrop(recipe.backdrop,view.width,view.height) : null;
        const out = context.createImageData(view.width,view.height);
        const dark = [0.01,0.02,0.025];
        for (let i=0;i<src.data.length;i+=4) {
          const sceneRgb = [0,1,2].map(channel=>transfer[src.data[i+channel]]);
          const bg = backdrop ? [0,1,2].map(channel=>transfer[backdrop.bytes[i+channel]]) : dark;
          const alpha = src.data[i+3]/255;
          if (recipe.treatment.blend === 'opaque') {
            const oriented = recipe.recipe.id === 'opaque-xr' ? [0.04,0.055,0.06] : dark;
            for (let c=0;c<3;c++) sceneRgb[c] = alpha * sceneRgb[c] + (1-alpha) * oriented[c];
          } else if (recipe.treatment.blend === 'additive') {
            for (let c=0;c<3;c++) sceneRgb[c] *= alpha;
          }
          const result = compositePreview([...sceneRgb,alpha],bg,recipe.treatment.blend);
          for (let c=0;c<3;c++) out.data[i+c] = Math.round(result[c]*255);
          out.data[i+3]=255;
        }
        context.putImageData(out,0,0);
      }

      lab = createDisplayLab({dispatch,onTreatment:renderPreview});
      fixture.append(lab.element,entry.element);
      document.body.append(overlay.root);
      lab.update(state);
      void controller.probe();

      window.check = () => ({phase:controller.getStatus().phase,selection:state.selectedItem?.id,
        preview:state.displayPreview,blend:state.actualSessionBlend,camera:camera.position.toArray(),
        exactScene:state.renderedContext===committedScene,actions:[...actions],runtimeRequests:selectCount,
        exists:!!navigator.xr,rendererPresent:!!presentation,poses,anchors:[...anchors],
        slate: presentation?.slate.group.position.toArray(),layers:{...state.overlays}});
      window.drive = {
        blend(value) { blendRequest = value; },
        frame(x=0) {
          camera.position.x = x;
          camera.updateMatrixWorld();
          presentation?.frame({getViewerPose(){
            poses += 1;
            return {transform:{position:{x,y:1.6,z:0},orientation:{x:0,y:0,z:0,w:1}}};
          }},camera);
          renderer.render(scene,camera);
        },
        ray(id) {
          const slate = presentation.slate;
          const layout = xrSlateLayout(presentation.tools.read().actions);
          const target = layout.targets.find(rect => rect.id === id);
          const point = slate.group.localToWorld(new THREE.Vector3(target.left+target.width/2-layout.width/2,
            layout.height/2-target.top-target.height/2,0));
          const direction = point.clone().sub(camera.position).normalize();
          const orientation = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0,0,-1),direction);
          const source = session.inputSources[0];
          const event = Object.assign(new Event('select'),{inputSource:source,frame:{
            getPose:() => ({transform:{position:camera.position,orientation}})
          }});
          session.dispatchEvent(event);
        },
        loss() { session.inputSources = []; session.dispatchEvent(new Event('inputsourceschange')); },
        identify() { return [source.toDataURL(),view.toDataURL()]; },
        suppress() {
          const event = new Event('beforexrselect',{bubbles:true,cancelable:true});
          overlay.tools.querySelector('button').dispatchEvent(event);
          return event.defaultPrevented;
        },
      };
    `}});
  const styles = (await Promise.all(['viewer/src/ui/theme.css','viewer/src/ui/components/components.css','viewer/src/ui/display/display.css']
    .map(file => readFile(resolve(root,file),'utf8')))).join('\n');
  const server = createServer((request,response) => {
    if (request.url === '/script.js') {
      response.setHeader('Content-Type','text/javascript');
      response.end(built.outputFiles[0].contents);
    } else {
      response.setHeader('Content-Type','text/html');
      response.end('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">' +
        '<style>' + styles + 'body{margin:0;background:var(--wb-canvas);color:var(--wb-text);font:14px system-ui}' +
        'main{display:flex;flex-wrap:wrap;gap:16px;padding:18px}#controls{max-width:320px}#source{position:absolute;left:-1000px}' +
        'canvas{max-width:100%;display:block;margin-bottom:12px}h1{font-size:18px;margin:0 0 10px}</style>' +
        '<main><section><h1>Simulated display review</h1><canvas id="preview"></canvas><canvas id="spatial"></canvas></section>' +
        '<aside id="controls"></aside></main><canvas id="source"></canvas><script type="module" src="/script.js"></script>');
    }
  });
  await new Promise(done => server.listen(0,'127.0.0.1',done));
  t.after(() => new Promise(done => server.close(done)));
  const browser = await chromium.launch({...(process.env.UI_BROWSER_CHANNEL ? {channel:process.env.UI_BROWSER_CHANNEL} : {}),
    args:['--enable-unsafe-swiftshader']});
  t.after(() => browser.close());
  return {browser,url:'http://127.0.0.1:' + server.address().port + '/'};
}

test('browser XR API boots and probes without automatic session requests', async t => {
  const {browser,url} = await setup(t);
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(url);
  await page.waitForFunction(() => typeof window.check === 'function' && window.check().phase !== 'checking');
  const state = await page.evaluate(() => window.check());
  assert.equal(state.runtimeRequests,0);
  assert.equal(state.blend,null);
  if (!state.exists) assert.equal(state.phase,'unsupported');
  assert.deepEqual(errors,[]);
});

test('browser renders fixed scene previews and dispatches identical DOM and world actions', async t => {
  const {browser,url} = await setup(t);
  const page = await browser.newPage({viewport:{width:900,height:740}});
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(url + '?fixture=1');
  await page.getByRole('button',{name:'Enter immersive VR'}).waitFor();
  const recipe = page.getByLabel('Display preview');
  const results = [];
  for (const name of ['flat-opaque','opaque-xr','video-passthrough','optical-additive']) {
    await recipe.selectOption(name);
    results.push(await page.evaluate(() => window.drive.identify()));
    await capture(page,name + '.png');
  }
  assert.equal(new Set(results.map(result => result[0])).size,1);
  assert.equal(new Set(results.map(result => result[1])).size,4);
  const backdrop = page.getByLabel('Checkerboard backdrop');
  for (const name of ['dim','bright','high-contrast']) {
    await backdrop.selectOption(name);
    await capture(page,'additive-' + name + '.png');
  }
  assert.equal(await page.getByText('Additive design preview — physical readability unmeasured').count(),1);
  const previewState = await page.evaluate(() => window.check());
  assert.equal(previewState.exactScene,true);
  assert.equal(previewState.selection,'survey-pin');
  assert.equal(previewState.runtimeRequests,0);
  for (const blend of ['opaque','alpha-blend','additive']) {
    await page.evaluate(value => window.drive.blend(value),blend);
    await page.getByRole('button',{name:'Enter immersive VR'}).click();
    await page.waitForFunction(blend => window.check().blend===blend,blend);
    await page.evaluate(() => window.drive.frame());
    const held = (await page.evaluate(() => window.check())).slate;
    const first = await page.locator('#spatial').screenshot();
    assert.equal(await page.evaluate(() => window.drive.suppress()),true);
    await page.evaluate(() => window.drive.ray('layers'));
    await page.getByRole('region',{name:'Immersive tool controls'}).getByRole('button',{name:'Contours'}).focus();
    await page.keyboard.press('Enter');
    assert.equal((await page.evaluate(() => window.check())).layers.contours,false);
    await page.evaluate(() => window.drive.ray('contours'));
    assert.equal((await page.evaluate(() => window.check())).layers.contours,true);
    await page.evaluate(() => window.drive.frame(0.1));
    const moving = await page.evaluate(() => window.check());
    assert.deepEqual(moving.slate,held);
    const moved = await page.locator('#spatial').screenshot();
    assert.notDeepEqual(moved,first);
    await capture(page,'spatial-' + blend + '.png');
    await page.evaluate(() => window.drive.loss());
    assert.match(await page.locator('#wb-xr-status').textContent(),/Keyboard controls/);
    const overlay = page.getByRole('region',{name:'Immersive tool controls'});
    await overlay.getByRole('button',{name:'Recenter'}).click();
    await page.evaluate(() => window.drive.frame(0.1));
    assert.notDeepEqual((await page.evaluate(() => window.check())).slate,held);
    await overlay.getByRole('button',{name:'Exit XR'}).click();
    await page.waitForFunction(() => window.check().phase==='idle');
    assert.equal(await page.evaluate(() => document.activeElement.dataset.xrEntry),'immersive-vr');
    const restored = await page.evaluate(() => window.check());
    assert.equal(restored.selection,'survey-pin');
    assert.equal(restored.preview,'optical-additive');
    assert.equal(restored.exactScene,true);
    assert.equal(restored.rendererPresent,false);
  }
  assert.deepEqual(errors,[]);
});
