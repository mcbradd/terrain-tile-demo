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
  frozen({id: 'dim', label: 'Dim illustration'}),
  frozen({id: 'bright', label: 'Bright illustration'}),
  frozen({id: 'high-detail', label: 'High-detail illustration'}),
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
    treatment: treatments.additive, defaultBackdrop:'high-detail'}),
]);
const recipes = new Map(DISPLAY_RECIPES.map(recipe => [recipe.id, recipe]));
export const DISPLAY_BACKDROP_REVISION = 'generated-room-v1';
export const ADDITIVE_TONE_MAP = 'linear-sum-clip-srgb-v1';
export const B4_DISPLAY_IDENTITY = frozen({
  id:'additive-preview', recipe:'optical-additive', backdrop:'high-detail', backdropRevision: DISPLAY_BACKDROP_REVISION,
  toneMap: ADDITIVE_TONE_MAP,
});

export function displayTreatment({displayPreview, actualSessionBlend}, backdrop) {
  const recipe = recipes.get(displayPreview) ?? recipes.get('flat-opaque');
  if (actualSessionBlend != null) {
    const treatment = Object.hasOwn(treatments, actualSessionBlend) ? treatments[actualSessionBlend] : null;
    if (!treatment) throw new RangeError('Unknown runtime blend mode');
    return {source:'runtime', backdrop:null, recipe:null, treatment};
  }
  const illustration = DISPLAY_BACKDROPS.some(item => item.id === backdrop) ? backdrop : recipe.defaultBackdrop;
  return {source:'preview', backdrop: recipe.defaultBackdrop ? illustration : null, recipe, treatment:recipe.treatment};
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

// Normalized sRGB backdrop samples. The generated wall/window/floor shapes are deliberately
// illustrative. Their stable revision identifies the comparison and B4 workload.
function backdropSample(id, x, y) {
  const floor = y > 0.69;
  if (id === 'dim') return floor ? [0.12, 0.14, 0.16] : [0.18 + x * 0.09, 0.21 + x * 0.06, 0.24 + x * 0.05];
  const window = x > 0.56 && x < 0.87 && y > 0.08 && y < 0.65;
  const seam = window && (Math.abs(x - 0.71) < 0.009 || Math.abs(y - 0.38) < 0.01);
  if (window && !seam) return [0.93, 0.95, 0.96];
  if (id === 'bright') return floor ? [0.66, 0.65, 0.61] : [0.78, 0.77, 0.73];
  const shadow = ((Math.floor(x * 22) + Math.floor(y * 17)) % 4 === 0) ? -0.10 : 0;
  if (floor) return [0.55 + shadow, 0.51 + shadow, 0.44 + shadow];
  const furniture = ((x < 0.48 && x > 0.08 && y > 0.52) || (x > 0.90 && y > 0.36));
  const stripe = Math.floor(x * 32) % 3 === 0 ? 0.12 : 0;
  return furniture ? [0.35 + stripe, 0.41 + stripe, 0.45 + stripe] :
    [0.68 + shadow, 0.65 + shadow, 0.6 + shadow];
}

export function generateDisplayBackdrop(id, width = 256, height = 144) {
  if (!DISPLAY_BACKDROPS.some(item => item.id === id) || !Number.isInteger(width) || !Number.isInteger(height) ||
      width < 1 || height < 1 || width > 2048 || height > 2048) throw new RangeError('Invalid illustration dimensions or ID');
  const bytes = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) for (let x = 0; x < width; x += 1) {
    const pixel = (y * width + x) * 4;
    const rgb = backdropSample(id, (x + 0.5) / width, (y + 0.5) / height);
    for (let channel = 0; channel < 3; channel += 1) bytes[pixel + channel] = Math.round(clamp(rgb[channel]) * 255);
    bytes[pixel + 3] = 255;
  }
  return {id, revision: DISPLAY_BACKDROP_REVISION, width, height, bytes, colorSpace:'srgb'};
}
