import {NormalBlending} from 'three';

export const INTRO_RISE_MS = 1400;
export const INTRO_FADE_MS = 840;
const ATTENTION_MS = 1600;
const EFFECT_SLOT_MS = 1000;
const MAP_CYCLE_MS = 6800;
const STEP_MS = ATTENTION_MS + EFFECT_SLOT_MS;
const LEAD_IN_MS = 700;
export const INTRO_RADIANS_PER_MS = Math.PI * 2 / 60000;
export const introSteps = ['terrain','slope','surface','imagery','grid','contours','radar','travel','entities','scatter','streams'];
const start = key => LEAD_IN_MS + introSteps.indexOf(key) * STEP_MS + ATTENTION_MS;
const layerKeys = ['contours','grid','streams','travel','scatter','radar'];
const ease = value => 1 - (1 - Math.max(0, Math.min(1, value))) ** 3;

/** One clock per displayed location. Refinements keep the same clock. */
export function createIntroMotion() {
  let location, run = 0, previous = null, elapsed = 0, entitiesAt = null, rotating = false, reduced = false;
  return {
    begin(id, reduce = false, {restart = false} = {}) {
      if (location === id && !restart) return false;
      run++;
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
      // Loading a surface can block a frame for seconds. Give every cue screen
      // time even then, while the orbit below stays tied to real elapsed time.
      const presenting = elapsed < LEAD_IN_MS + introSteps.length * STEP_MS;
      if (location) elapsed += presenting ? Math.min(delta,100) : delta;
      const terrainRise = reduced || !location ? 1 : ease((elapsed-start('terrain')) / INTRO_RISE_MS);
      return {
        location, run, elapsed, rotating,
        footprint: terrainRise,
        step: Math.floor((elapsed-LEAD_IN_MS)/STEP_MS),
        activatedStep: Math.floor((elapsed-LEAD_IN_MS-ATTENTION_MS)/STEP_MS),
        cycle: Math.floor((elapsed-LEAD_IN_MS-introSteps.length*STEP_MS)/MAP_CYCLE_MS),
        imagery: reduced || !location ? 1 : ease((elapsed-start('imagery')) / INTRO_FADE_MS),
        complete: reduced || !location || entitiesAt !== null && elapsed >= entitiesAt + 1600 + INTRO_FADE_MS &&
          elapsed >= start('streams') + INTRO_FADE_MS,
        rise: terrainRise,
        angle: location && rotating && visible ? delta * INTRO_RADIANS_PER_MS : 0,
        feature: index => reduced || !location ? 1 : ease((elapsed - start(layerKeys[index])) / INTRO_FADE_MS),
        entity: (index, count) => reduced || !location ? 1 : entitiesAt === null ? 0 :
          ease((elapsed - entitiesAt - index * Math.min(320, 1600 / Math.max(1, count - 1))) / INTRO_FADE_MS),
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
