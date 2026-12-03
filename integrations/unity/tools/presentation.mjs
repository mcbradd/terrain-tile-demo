import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';

export async function waitForUnityFrame(page, expected, {after = 0, timeout = 60_000} = {}) {
  const result = await page.waitForFunction(({expected, after}) => {
    const {unityState, unityFrame, unityAoi, unityMaterial, unityView, unityGrid} = document.documentElement.dataset;
    const frame = {revision:Number(unityFrame),aoi:unityAoi,material:unityMaterial,view:unityView,grid:unityGrid};
    const pending = document.getElementById('unity')?.terrainFrameRevision;
    return unityState === 'interactive' && Number.isSafeInteger(frame.revision) && frame.revision > after && pending === frame.revision &&
      Object.entries(expected).every(([key, value]) => frame[key] === value) && frame;
  }, {expected, after}, {timeout});
  try {
    return await result.jsonValue();
  } finally {
    await result.dispose();
  }
}

export async function selectUnityFrame(page, method, value, expected) {
  const after = await page.locator('html').getAttribute('data-unity-frame');
  assert.ok(Number(after) > 0, 'Switch requires a previously presented Unity frame');
  await page.evaluate(([method, value]) => window.terrainCompanion.SendMessage('TerrainCompanion', method, value), [method, value]);
  return waitForUnityFrame(page, expected, {after:Number(after)});
}

function assertVisibleRelief({width,height,regions}) {
  assert.ok(Number.isSafeInteger(width) && width >= 64 && Number.isSafeInteger(height) && height >= 64 &&
    regions.length === 2 && regions.every(({p10,p90}) => Number.isInteger(p10) && Number.isInteger(p90) &&
      p10 >= 0 && p90 <= 255 && p90 - p10 >= 16), 'Unity canvas still shows a splash or blank frame');
}

export async function presentedCanvasProof(page, pixels, frame) {
  // Sample the visible relief on both sides below the center of the canvas.
  // A blank screen or the centered engine splash is flat in these regions.
  const measured = await page.evaluate(async encoded => {
    const bytes = Uint8Array.from(atob(encoded), value => value.charCodeAt(0));
    const image = await createImageBitmap(new Blob([bytes], {type:'image/png'}));
    try {
      const {width,height} = image;
      const canvas = new OffscreenCanvas(width, height);
      const context = canvas.getContext('2d');
      context.drawImage(image, 0, 0);
      const data = context.getImageData(0,0,width,height).data;
      return {width,height,samples:[230,500].map(left=>{
        const values=[];
        for(let y=0;y<16;y++) for(let x=0;x<16;x++) {
          const offset=(Math.round((610+y*15)*height/1000)*width+Math.round((left+x*15)*width/1000))*4;
          values.push(Math.round((2126*data[offset]+7152*data[offset+1]+722*data[offset+2])/10_000));
        }
        return values;
      })};
    } finally {image.close();}
  }, pixels.toString('base64'));
  const regions=measured.samples.map(values=>{
    values.sort((a,b)=>a-b);
    return {p10:values[25],p90:values[230]};
  });
  const dimensions={width:measured.width,height:measured.height};
  assertVisibleRelief({...dimensions,regions});
  return {...frame,...dimensions,regions,imageSha256:createHash('sha256').update(pixels).digest('hex')};
}

async function verifyCaptureState(page, frame, stage) {
  const current = await page.evaluate(() => {
    const {unityState,unityFrame,unityAoi,unityMaterial,unityView,unityGrid} = document.documentElement.dataset;
    const revision=Number(unityFrame);
    return unityState === 'interactive' && document.getElementById('unity')?.terrainFrameRevision === revision &&
      {revision,aoi:unityAoi,material:unityMaterial,view:unityView,grid:unityGrid};
  });
  assert.deepEqual(current,frame,`Unity presentation changed ${stage} the canvas capture`);
}

export async function captureUnityCanvas(page, frame, options) {
  await verifyCaptureState(page,frame,'before');
  const pixels=await page.locator('#unity').screenshot(options);
  const capturedAt=performance.now();
  await verifyCaptureState(page,frame,'during');
  return {pixels,capturedAt,proof:await presentedCanvasProof(page,pixels,frame)};
}
