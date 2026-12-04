const frozen = Object.freeze;
const treatments = frozen({
  opaque: frozen({blend: 'opaque', clearAlpha: 1, background: 'scene', slateFill: 1, slateMaxLabels: 6,
    terrainDetail: 0.7, contourDensity: 0.8, specular: 0.6, contactShadow: true}),
  'alpha-blend': frozen({blend: 'alpha-blend', clearAlpha: 0, background: 'compositor', slateFill: 0.88,
    slateMaxLabels: 6, terrainDetail: 0.65, contourDensity: 0.7, specular: 0.55, contactShadow: false}),
  additive: frozen({blend: 'additive', clearAlpha: 1, background: 'black', slateFill: 0, slateMaxLabels: 3,
    terrainDetail: 0.4, contourDensity: 0.35, specular: 0.25, contactShadow: false}),
});
export const SESSION_BLEND_MODES = frozen(Object.keys(treatments));
export const DISPLAY_BACKDROPS = frozen([
  frozen({id: 'dim', label: 'Dim'}),
  frozen({id: 'bright', label: 'Bright'}),
  frozen({id: 'high-contrast', label: 'High contrast'}),
]);
export const DISPLAY_RECIPES = frozen([
  frozen({id:'flat-opaque', label:'Flat opaque', description:'Solid backing for essential text.',
    treatment: frozen({...treatments.opaque, terrainDetail: 1, contourDensity: 1, specular: 1})}),
  frozen({id:'opaque-xr', label:'Opaque immersive XR preview',
    description:'Illustrative spatial layout with stable backing and reduced detail.', treatment: treatments.opaque}),
  frozen({id:'video-passthrough', label:'Video-passthrough preview',
    description:'Alpha composition over a generated background. Room tracking and occlusion are unmeasured.',
    treatment: treatments['alpha-blend'], defaultBackdrop:'bright'}),
  frozen({id:'optical-additive', label:'Optical additive preview',
    description:'Additive design preview — physical readability unmeasured',
    treatment: treatments.additive, defaultBackdrop:'high-contrast'}),
]);
const recipes = new Map(DISPLAY_RECIPES.map(recipe => [recipe.id, recipe]));
export const DISPLAY_BACKDROP_REVISION = 'grayscale-checker-v2';
export const ADDITIVE_TONE_MAP = 'linear-sum-clip-srgb-v1';
export const B4_DISPLAY_IDENTITY = frozen({
  id:'additive-preview', recipe:'optical-additive', backdrop:'high-contrast', backdropRevision: DISPLAY_BACKDROP_REVISION,
  toneMap: ADDITIVE_TONE_MAP,
});

export function displayTreatment({displayPreview, actualSessionBlend}, backdrop) {
  const recipe = recipes.get(displayPreview) ?? recipes.get('flat-opaque');
  if (actualSessionBlend != null) {
    const treatment = Object.hasOwn(treatments, actualSessionBlend) ? treatments[actualSessionBlend] : null;
    if (!treatment) throw new RangeError('Unknown runtime blend mode');
    return {source:'runtime', backdrop:null, recipe:null, treatment};
  }
  const selectedBackdrop = DISPLAY_BACKDROPS.some(item => item.id === backdrop) ? backdrop : recipe.defaultBackdrop;
  return {source:'preview', backdrop: recipe.defaultBackdrop ? selectedBackdrop : null, recipe, treatment:recipe.treatment};
}

const clamp = (n) => Math.max(0, Math.min(1, n));
export function srgbToLinear(channel) {
  return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
}
export function linearToSrgb(channel) {
  const value = clamp(channel);
  return value <= 0.0031308 ? 12.92 * value : 1.055 * value ** (1 / 2.4) - 0.055;
}

// Render targets are scene-linear. Alpha samples are straight by default. GPU renderers
// using premultiplied targets must supply that convention here and to the preview shader.
export function compositePreview(scene, background, blend, {premultiplied = false} = {}) {
  if (!SESSION_BLEND_MODES.includes(blend) || scene?.length !== 4 || background?.length !== 3 ||
      ![...scene, ...background].every(Number.isFinite) || scene[3] < 0 || scene[3] > 1) {
    throw new TypeError('Expected finite linear RGB, a straight or premultiplied RGBA sample, and a known blend');
  }
  const alpha = scene[3];
  return Array.from(background, (value, channel) => {
    if (blend === 'opaque') return linearToSrgb(scene[channel]);
    if (blend === 'additive') return linearToSrgb(value + Math.max(0, scene[channel]));
    return linearToSrgb(value * (1 - alpha) + scene[channel] * (premultiplied ? 1 : alpha));
  });
}

// Four neutral sRGB values in a repeating 2 × 2 tile. Every preset
// uses the same geometry so only the contrast and brightness change.
const BACKDROP_TONES = frozen({
  dim: frozen([32, 64, 79, 49]),
  bright: frozen([148, 194, 218, 172]),
  'high-contrast': frozen([35, 224, 156, 68]),
});

export function generateDisplayBackdrop(id, width = 256, height = 144) {
  if (!DISPLAY_BACKDROPS.some(item => item.id === id) || !Number.isInteger(width) || !Number.isInteger(height) ||
      width < 1 || height < 1 || width > 2048 || height > 2048) throw new RangeError('Invalid checkerboard dimensions or ID');
  const bytes = new Uint8Array(width * height * 4);
  const cell = Math.max(1, Math.min(width, height) / 6);
  const tones = BACKDROP_TONES[id];
  for (let y = 0; y < height; y += 1) for (let x = 0; x < width; x += 1) {
    const pixel = (y * width + x) * 4;
    const column = Math.floor(x / cell) % 2;
    const row = Math.floor(y / cell) % 2;
    const gray = tones[row * 2 + column];
    bytes.fill(gray, pixel, pixel + 3);
    bytes[pixel + 3] = 255;
  }
  return {id, revision: DISPLAY_BACKDROP_REVISION, width, height, bytes, colorSpace:'srgb'};
}
