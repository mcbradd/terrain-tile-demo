import {NormalBlending} from 'three';

export const INTRO_RISE_MS = 700;
export const INTRO_FADE_MS = 420;
export const INTRO_STEP_MS = 850;
export const INTRO_RADIANS_PER_MS = Math.PI * 2 / 60000;
export const introSteps = ['terrain','scale','grid','contours','radar','imagery','travel','entities','scatter','streams'];
const start = key => 350 + introSteps.indexOf(key) * INTRO_STEP_MS;
const layerKeys = ['contours','grid','streams','travel','scatter','radar'];
const ease = value => 1 - (1 - Math.max(0, Math.min(1, value))) ** 3;

/** One clock per displayed location. Refinements keep the same clock. */
export function createIntroMotion() {
  let location, previous = null, elapsed = 0, entitiesAt = null, rotating = false, reduced = false;
  return {
    begin(id, reduce = false) {
      if (location === id) return false;
      location = id; previous = null; elapsed = 0; entitiesAt = null;
      reduced = reduce; rotating = !reduce;
      return true;
    },
    entitiesReady() { entitiesAt ??= Math.max(elapsed, start('entities')); },
    stop() { rotating = false; reduced = true; },
    tick(now, {visible = true, reducedMotion = reduced} = {}) {
      if (reducedMotion) { reduced = true; rotating = false; }
      const delta = visible && previous !== null ? Math.max(0, now - previous) : 0;
      previous = visible ? now : null;
      if (location) elapsed += delta;
      return {
        location, elapsed, rotating,
        footprint: reduced || !location ? 1 : ease((elapsed-start('terrain')) / 700),
        step: Math.floor((elapsed-350)/INTRO_STEP_MS),
        imagery: reduced || !location ? 1 : ease((elapsed-start('imagery')) / INTRO_FADE_MS),
        complete: reduced || !location || entitiesAt !== null && elapsed >= entitiesAt + 800 + INTRO_FADE_MS &&
          elapsed >= start('streams') + INTRO_FADE_MS,
        rise: reduced || !location ? 1 : ease((elapsed-start('scale')) / INTRO_RISE_MS),
        angle: location && rotating && visible ? delta * INTRO_RADIANS_PER_MS : 0,
        feature: index => reduced || !location ? 1 : ease((elapsed - start(layerKeys[index])) / INTRO_FADE_MS),
        entity: (index, count) => reduced || !location ? 1 : entitiesAt === null ? 0 :
          ease((elapsed - entitiesAt - index * Math.min(160, 800 / Math.max(1, count - 1))) / INTRO_FADE_MS),
      };
    },
  };
}

// Raw terrain shaders do not consume Material.opacity. Give raw feature materials
// their own alpha uniform; restore all original render flags after each reveal.
const fades = new WeakMap();
export function fadeMaterial(material, amount) {
  let saved = fades.get(material);
  if (!saved) {
    if (amount === 1) return;
    saved = {opacity:material.opacity, transparent:material.transparent,
      depthWrite:material.depthWrite, blending:material.blending, alpha:{value:1}};
    fades.set(material,saved);
    if (material.isRawShaderMaterial) {
      material.uniforms.u_introAlpha = saved.alpha;
      material.fragmentShader = material.fragmentShader.replace(/void main\s*\(\s*\)/, 'void introShade()') +
        '\nuniform float u_introAlpha;\nvoid main() { introShade(); fragColor.a *= u_introAlpha; }\n';
      material.needsUpdate = true;
    }
  }
  saved.alpha.value = amount;
  if (!material.isRawShaderMaterial) material.opacity = saved.opacity * amount;
  const transparent = amount < 1 || saved.transparent;
  if (material.transparent !== transparent) material.needsUpdate = true;
  material.transparent = transparent;
  material.depthWrite = amount < 1 ? false : saved.depthWrite;
  material.blending = amount < 1 ? NormalBlending : saved.blending;
}
