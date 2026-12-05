import {evaluatePortableTriangleLimit, makeTriangleFailureFixture} from '../../portable_validation.js';
import {button, element, hashDisclosure, status} from '../components/controls.js';

const GENERATOR = 'ent_generator_portable_a';
export function portableCorrection(descriptor, loadBytes, limit = 400) {
  const lod = descriptor.schema === 2 && descriptor.id === GENERATOR && descriptor.lods.find(item => item.n === 2);
  if (!lod || !Number.isSafeInteger(limit) || limit < 1 || limit > 7000 || lod.tris > limit) return null;
  let original;
  let overBudget;
  let before;
  let corrected = false;
  let canceled = false;
  let busy = false;
  const report = element('div', {role: 'status', 'aria-label': 'Portable validation result'});
  const useCorrected = button('Use corrected fixture', async () => {
    if (!before || busy || canceled) return;
    corrected = true;
    await validate();
    if (!canceled) run.focus();
  }, {disabled: true});
  const run = button('Run validation', validate, {variant: 'primary'});

  async function validate() {
    if (busy || canceled) return;
    busy = true;
    run.disabled = true;
    useCorrected.disabled = true;
    report.replaceChildren(status('loading', original ? 'Checking LOD 2 fixture' : 'Reading LOD 2 fixture'));
    try {
      if (!original) {
        const source = await loadBytes(lod);
        if (canceled) return;
        const check = evaluatePortableTriangleLimit(source, limit);
        if (check.status !== 'pass' || check.measured !== lod.tris) throw new Error('Expected exact authored GLB');
        overBudget = makeTriangleFailureFixture(source, limit);
        original = source;
      }
      const bytes = corrected ? original : overBudget;
      const start = performance.now();
      const result = evaluatePortableTriangleLimit(bytes, limit);
      const elapsed = performance.now() - start;
      const digest = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))]
        .map(byte => byte.toString(16).padStart(2, '0')).join('');
      if (canceled) return;
      if (result.status === 'invalid') throw new Error(result.reason);
      if (corrected && digest !== lod.sha256) throw new Error('Corrected bytes differ from the authored LOD');

      const passes = result.status === 'pass';
      if (!corrected && !passes) before = result.measured;
      report.replaceChildren(element('div', {'data-fixture-sha256': digest},
        status(passes ? 'success' : 'failure', passes ? 'Fixture passed' : 'Fixture failed',
          result.rule + ' · ' + result.region + ' · ' + result.measured + ' / ' + result.limit + ' ' + result.unit),
        element('p', {class: 'wb-muted'}, result.reason),
        element('p', {class: 'wb-muted'}, 'Rule evaluation · ' + elapsed.toFixed(2) + ' ms (download excluded)'),
        corrected && passes && before != null ?
          element('p', {class: 'wb-muted'}, 'Before ' + before + ' triangles · After ' + result.measured + ' triangles') : '',
        hashDisclosure(digest)));
      useCorrected.disabled = corrected || passes;
    } catch {
      if (!canceled) report.replaceChildren(status('unavailable', 'Validation fixture unavailable',
        'The authored LOD 2 download could not be checked. Run validation to retry.'));
    } finally {
      busy = false;
      if (!canceled) run.disabled = false;
    }
  }

  return {element: element('section', {class: 'wb-card'}, element('h2', {}, 'Portable validation fixture'),
    element('p', {}, `The failure fixture adds geometry to a local copy of the authored LOD 2 until it exceeds the ${limit}-triangle limit. Use corrected fixture checks the released ${lod.tris}-triangle bytes.`),
    element('div', {class: 'wb-card-actions'}, run, useCorrected), report),
  dispose() { canceled = true; }};
}
