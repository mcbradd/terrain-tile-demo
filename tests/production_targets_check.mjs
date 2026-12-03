import assert from 'node:assert/strict';
import {launchBrowser} from './verification_browser.mjs';

const base = new URL(process.argv[2] ?? 'http://127.0.0.1:8293/');
const browser = await launchBrowser('chromium',{software:true});
if (!browser) throw new Error('Required Chromium browser unavailable');
try {
  const config = await fetch(new URL('config.json',base)).then(response => response.json());
  const page = await browser.newPage({viewport:{width:1920,height:1080},deviceScaleFactor:1});
  const errors = [];
  page.on('pageerror',error => errors.push(error.message));
  const rows = [];
  for (const [aoi,profiles] of Object.entries(config.contexts)) {
    for (const profile of profiles) {
      await page.goto(new URL('?aoi=' + aoi + '&profile=' + profile,base).href);
      await page.waitForFunction(() => window.tilepipe?.frameSurface?.coverage === 'settled');
      const state = await page.evaluate(() => {
        const viewer = window.tilepipe;
        const {renderer,sceneTarget} = viewer.rendererResources();
        const gl = renderer.getContext();
        const previous = renderer.getRenderTarget();
        renderer.setRenderTarget(sceneTarget);
        const encoding = gl.getFramebufferAttachmentParameter(gl.FRAMEBUFFER,gl.COLOR_ATTACHMENT0,
          gl.FRAMEBUFFER_ATTACHMENT_COLOR_ENCODING);
        const bits = gl.getFramebufferAttachmentParameter(gl.FRAMEBUFFER,gl.COLOR_ATTACHMENT0,
          gl.FRAMEBUFFER_ATTACHMENT_ALPHA_SIZE);
        const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
        renderer.setRenderTarget(previous);
        const profile = viewer.tile.profiles[viewer.profile];
        const declared = viewer.committedSurface.chunks.every(row => {
          const chunk = viewer.tile.chunks.find(item => item.id === row.id);
          return profile.selection[row.id] === row.k && chunk.lods[row.k].sha256 === row.sha256;
        });
        return {aoi:viewer.tile.tile_id,profile:viewer.profile,depth:gl.getContextAttributes().depth,
          complete:status === gl.FRAMEBUFFER_COMPLETE,srgb:encoding === gl.SRGB,alphaBits:bits,
          recipe:viewer.renderTargetRecipe,nominalPx:profile.error_px_nominal,declared};
      });
      assert.equal(state.aoi,aoi);
      assert.equal(state.profile,profile);
      assert.equal(state.depth,true,'native XR option retains a depth-capable context');
      assert.equal(state.complete,true);
      assert.equal(state.srgb,profile === 'mobile_ar');
      assert.equal(state.alphaBits,profile === 'mobile_ar' ? 8 : 16);
      assert.equal(state.declared,true);
      assert.ok(state.nominalPx <= 4);
      rows.push(state);
    }
  }
  assert.deepEqual(errors,[]);
  assert.equal(rows.length,6);
  console.log(JSON.stringify({scope:'actual framebuffer storage and committed nominal source-bound selection',rows}));
} finally {await browser.close();}
