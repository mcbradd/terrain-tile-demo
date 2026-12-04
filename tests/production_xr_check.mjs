import assert from 'node:assert/strict';
import {launchBrowser} from './verification_browser.mjs';
import {launchStableBrowser} from '../tools/release/stable_browser.mjs';

const base = new URL(process.argv[2] ?? 'http://127.0.0.1:8293/');
const browserName = process.env.EXPERIENCE_BROWSER ?? 'chromium';
const stableFirefox = browserName === 'firefox' && process.env.EXPERIENCE_STABLE === '1';
// Gecko BiDi does not apply the context media override. Pin motion only in this fixture's Firefox profile.
const browser = stableFirefox ? await launchStableBrowser(browserName,{software:true,reducedMotion:false}) :
  await launchBrowser(browserName,{software:true});
if (!browser) throw new Error('Required XR browser unavailable');
if (stableFirefox) console.log('Browser: firefox ' + browser.version());
try {
  const page = await browser.newPage({viewport:{width:1366,height:768},reducedMotion:'no-preference'});
  const errors = [];
  page.on('pageerror',error => errors.push(error.message));
  page.on('console',message => {
    if (message.type() === 'error') errors.push(message.text());
  });
  await page.addInitScript(() => {
    const runtime = {blend:'opaque',requested:0,ended:0};
    const identity = [1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1];
    const transform = (x,y,z) => {
      const matrix = [...identity];
      matrix[12] = x; matrix[13] = y; matrix[14] = z;
      return {matrix,position:{x,y,z},orientation:{x:0,y:0,z:0,w:1}};
    };
    const near = 0.05, far = 20, f = 1/Math.tan(Math.PI/6);
    const projection = [f*1.5,0,0,0, 0,f,0,0, 0,0,(far+near)/(near-far),-1, 0,0,2*far*near/(near-far),0];
    class FixtureSession extends EventTarget {
      environmentBlendMode = runtime.blend;
      interactionMode = 'world-space';
      domOverlayState = {type:'screen'};
      enabledFeatures = [];
      inputSources = [];
      renderState = {depthNear:near,depthFar:far,layers:undefined};
      async requestReferenceSpace() { return new EventTarget(); }
      updateRenderState(next) { Object.assign(this.renderState,next); }
      requestAnimationFrame(callback) {
        return window.requestAnimationFrame(timestamp => callback(timestamp,{
          session:this,
          getViewerPose:() => ({transform:transform(0,1.6,0),
            views:[{eye:'left',projectionMatrix:projection,transform:transform(-0.03,1.6,0)},
              {eye:'right',projectionMatrix:projection,transform:transform(0.03,1.6,0)}]}),
        }));
      }
      cancelAnimationFrame(handle) {window.cancelAnimationFrame(handle);}
      async end() { runtime.ended += 1; this.dispatchEvent(new Event('end')); }
    }

    Object.defineProperty(window,'XRWebGLBinding',{value:undefined,configurable:true});
    runtime.desktopPose = () => [...tilepipe.camera.position.toArray(),...tilepipe.controls.target.toArray()];
    Object.defineProperty(WebGL2RenderingContext.prototype,'makeXRCompatible',{value:async () => {
      if (!runtime.pauseAttachment) return;
      runtime.attachPose = runtime.desktopPose();
      await new Promise(resolve => {runtime.resumeAttachment = resolve;});
    },configurable:true});
    Object.defineProperty(window,'XRWebGLLayer',{value:class {
      framebufferWidth = 768;
      framebufferHeight = 576;
      ignoreDepthValues = true;
      fixedFoveation = 0;
      constructor(session,gl) {
        const framebuffer = gl.createFramebuffer();
        const texture = gl.createTexture();
        const depth = gl.createRenderbuffer();
        gl.bindTexture(gl.TEXTURE_2D,texture);
        gl.texStorage2D(gl.TEXTURE_2D,1,gl.RGBA8,this.framebufferWidth,this.framebufferHeight);
        gl.bindRenderbuffer(gl.RENDERBUFFER,depth);
        gl.renderbufferStorage(gl.RENDERBUFFER,gl.DEPTH_COMPONENT16,this.framebufferWidth,this.framebufferHeight);
        gl.bindFramebuffer(gl.FRAMEBUFFER,framebuffer);
        gl.framebufferTexture2D(gl.FRAMEBUFFER,gl.COLOR_ATTACHMENT0,gl.TEXTURE_2D,texture,0);
        gl.framebufferRenderbuffer(gl.FRAMEBUFFER,gl.DEPTH_ATTACHMENT,gl.RENDERBUFFER,depth);
        if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) throw new Error('Fixture framebuffer failed');
        gl.bindFramebuffer(gl.FRAMEBUFFER,null);
        gl.bindRenderbuffer(gl.RENDERBUFFER,null);
        gl.bindTexture(gl.TEXTURE_2D,null);
        this.framebuffer = framebuffer;
        session.addEventListener('end',() => {
          gl.deleteFramebuffer(framebuffer);
          gl.deleteRenderbuffer(depth);
          gl.deleteTexture(texture);
        },{once:true});
      }
      getViewport(view) {
        const width = this.framebufferWidth/2;
        return {x:view.eye==='left' ? 0 : width,y:0,width,height:this.framebufferHeight};
      }
    },configurable:true});
    Object.defineProperty(navigator,'xr',{value:{isSessionSupported:async () => true,
      requestSession:async () => {runtime.requested += 1; return new FixtureSession();}},configurable:true});
    window.fixtureXr = runtime;
  });
  await page.goto(base.href);
  const opener = page.getByRole('button',{name:'Enter immersive VR'});
  await opener.waitFor();
  await page.waitForFunction(() => window.tilepipe?.workbench?.getState().renderedContext?.coverage === 'settled' &&
    !document.querySelector('[data-xr-entry="immersive-vr"]').disabled);
  assert.equal(await page.evaluate(() => window.fixtureXr.requested),0);
  assert.equal(await page.evaluate(() => matchMedia('(prefers-reduced-motion: reduce)').matches),false,
    'XR Fit interruption fixture requires the browser to enable motion');
  const desktopPose = () => page.evaluate(() => window.fixtureXr.desktopPose());
  const initial = await desktopPose();
  await page.locator('canvas#view').press('Shift+ArrowRight');
  const panned = await desktopPose();
  assert.ok(Math.hypot(panned[3]-initial[3],panned[5]-initial[5]) > 0.01,'Pan moves the target before Fit starts');
  // Start Fit and request the fixture session in one browser task. Hold the renderer
  // attachment open past the tween deadline to detect any stale desktop camera updates.
  const fitStarted = await page.getByRole('button',{name:'Fit',exact:true}).evaluate(button => {
    window.fixtureXr.pauseAttachment = true;
    const before = window.fixtureXr.desktopPose();
    button.click();
    const after = window.fixtureXr.desktopPose();
    document.querySelector('[data-xr-entry="immersive-vr"]').click();
    return {before,after};
  });
  assert.deepEqual(fitStarted.after,fitStarted.before,'Fit starts without snapping the panned camera');
  await page.waitForFunction(() => !!window.fixtureXr.resumeAttachment);
  const saved = await page.evaluate(() => window.fixtureXr.attachPose);
  assert.ok(Math.hypot(saved[3]-initial[3],saved[5]-initial[5]) > 0.01,
    'XR attaches before Fit reaches the terrain target');
  const assertPose = actual => assert.ok(actual.every((value,index) => Math.abs(value-saved[index]) <= 1e-10),
    'Fit changes a camera pose saved for immersive handoff: ' + JSON.stringify({saved,actual}));
  await page.waitForTimeout(350);
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));
  assertPose(await desktopPose());
  await page.evaluate(() => {
    window.fixtureXr.pauseAttachment = false;
    window.fixtureXr.resumeAttachment();
  });
  const mirror = page.getByRole('region',{name:'Immersive tool controls'});
  await mirror.getByRole('button',{name:'Exit XR'}).click();
  await page.waitForFunction(() => window.tilepipe.workbench.getState().actualSessionBlend === null);
  assertPose(await desktopPose());

  await page.getByLabel('Display preview').selectOption('optical-additive');
  const desktop = await page.evaluate(() => ({
    fields:window.tilepipe.workbench.getState().renderedContext.activeSurfaceId,
    camera:window.tilepipe.camera.position.toArray(),route:location.href,
  }));
  for (const blend of ['opaque','alpha-blend','additive']) {
    await page.evaluate(blend => {window.fixtureXr.blend = blend;},blend);
    await opener.click();
    const observed = await page.evaluate(() => new Promise(resolve => {
      const viewer = window.tilepipe;
      const stop = viewer.observeFrames(sample => {
        if (sample.mode === 'xr') {
          const context = viewer.renderer.getContext();
          const pixel = new Uint8Array(4);
          context.readPixels(0,575,1,1,context.RGBA,context.UNSIGNED_BYTE,pixel);
          stop();
          resolve({sample,blend:viewer.workbench.getState().actualSessionBlend,
            cameraCount:viewer.renderer.xr.getCamera().cameras.length,clear:viewer.renderer.getClearAlpha(),pixel:[...pixel]});
        }
      });
    }));
    assert.equal(observed.blend,blend);
    assert.equal(observed.cameraCount,2);
    assert.equal(observed.sample.effective.actualSessionBlend,blend);
    assert.equal(observed.sample.activeSurfaceId,desktop.fields);
    assert.equal(observed.clear,blend==='alpha-blend'?0:1);
    assert.equal(observed.pixel[3],blend==='alpha-blend'?0:255);
    if (blend !== 'opaque') assert.deepEqual(observed.pixel.slice(0,3),[0,0,0]);
    assert.ok(observed.sample.whole.triangles > 0);
    assert.ok(observed.sample.scene.triangles >= 2 * 50000);
    await mirror.getByRole('button',{name:'Recenter'}).click();
    await mirror.getByRole('button',{name:'Exit XR'}).click();
    await page.waitForFunction(() => window.tilepipe.workbench.getState().actualSessionBlend === null);
    const restore = await page.evaluate(() => ({
      position:window.tilepipe.camera.position.toArray(),preview:window.tilepipe.workbench.getState().displayPreview,
      focus:document.activeElement.dataset.xrEntry,route:location.href,isPresenting:window.tilepipe.renderer.xr.isPresenting,
    }));
    assert.ok(restore.position.every((value,index) => Math.abs(value-desktop.camera[index]) <= 1e-10));
    assert.equal(restore.preview,'optical-additive');
    assert.equal(restore.focus,'immersive-vr');
    assert.equal(restore.route,desktop.route);
    assert.equal(restore.isPresenting,false);
  }
  assert.equal(await page.evaluate(() => window.fixtureXr.ended),4);
  assert.deepEqual(errors,[]);
  console.log('PASS production XR simulator: real WebGL stereo, compositor alpha, runtime blend and restoration');
} finally {await browser.close();}
