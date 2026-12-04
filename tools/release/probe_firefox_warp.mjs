import assert from 'node:assert/strict';
import {launchStableBrowser} from './stable_browser.mjs';

assert.equal(process.platform,'win32');
assert.equal(process.env.TERRAIN_FIREFOX_WARP,'1');
for (const coarse of [false,true]) {
  const browser = await launchStableBrowser('firefox',{software:true,coarse});
  try {
    const page = await browser.newPage({hasTouch:coarse});
    const rendered = await page.evaluate(() => {
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 1;
      const gl = canvas.getContext('webgl2');
      if (!gl) return null;
      const debug = gl.getExtension('WEBGL_debug_renderer_info');
      gl.clearColor(17/255,34/255,51/255,1);
      gl.clear(gl.COLOR_BUFFER_BIT);
      const pixel = new Uint8Array(4);
      gl.readPixels(0,0,1,1,gl.RGBA,gl.UNSIGNED_BYTE,pixel);
      return {renderer:debug && gl.getParameter(debug.UNMASKED_RENDERER_WEBGL),pixel:[...pixel]};
    });
    assert.ok(rendered,'Firefox did not create a WebGL2 context');
    assert.match(rendered.renderer,/Microsoft Basic Render Driver|WARP/i);
    assert.deepEqual(rendered.pixel,[17,34,51,255]);
    console.log(JSON.stringify({version:browser.version(),coarse,...rendered}));
  } finally {await browser.close();}
}
