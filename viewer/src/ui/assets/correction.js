import {evaluatePortableTriangleLimit, makeTriangleFailureFixture} from '../../portable_validation.js';
import {button, element, status} from '../components/controls.js';

const GENERATOR = 'ent_generator_portable_a';
const LOD2_LIMIT = 400;

export function portableCorrection(descriptor, loadBytes) {
  const lod = descriptor.schema === 2 && descriptor.id === GENERATOR && descriptor.lods.find(item => item.n === 2);
  if (!lod || lod.tris !== LOD2_LIMIT) return null;
  let original;
  let overBudget;
  let corrected = false;
  let canceled = false;
  const report = element('div', {role: 'status'});
  const useCorrected = button('Use corrected fixture', () => {
    corrected = true;
    useCorrected.disabled = true;
    report.replaceChildren(status('neutral', 'Corrected fixture selected', 'Run validation to evaluate its GLB bytes.'));
    run.focus();
  }, {disabled: true});
  const run = button('Run validation', async () => {
    run.disabled = true;
    report.replaceChildren(status('loading', 'Reading LOD 2 fixture'));
    try {
      if (!original) {
        const source = await loadBytes(lod);
        const check = evaluatePortableTriangleLimit(source, LOD2_LIMIT);
        if (check.status !== 'pass' || check.measured !== LOD2_LIMIT) throw new Error('Expected at-limit authored GLB');
        original = source;
        overBudget = makeTriangleFailureFixture(source);
      }
      if (canceled) return;
      const result = evaluatePortableTriangleLimit(corrected ? original : overBudget, LOD2_LIMIT);
      const passes = result.status === 'pass';
      report.replaceChildren(status(passes ? 'success' : 'failure', passes ? 'Fixture passed' : 'Fixture failed',
        `${result.rule} · ${result.region} · ${result.measured ?? 'Unavailable'} / ${result.limit} ${result.unit}`),
        element('p', {class: 'wb-muted'}, result.reason));
      useCorrected.disabled = corrected || result.status !== 'fail';
    } catch {
      if (!canceled) report.replaceChildren(status('unavailable', 'Validation fixture unavailable',
        'The authored LOD 2 download could not be checked. Run validation to retry.'));
    } finally {
      if (!canceled) run.disabled = false;
    }
  }, {variant: 'primary'});
  return {element: element('section', {class: 'wb-card'}, element('h2', {}, 'Portable validation fixture'),
    element('p', {}, 'The failure fixture adds one triangle to a local copy of the authored LOD 2. Use corrected fixture returns to the released 400-triangle bytes.'),
    element('div', {class: 'wb-card-actions'}, run, useCorrected), report),
  dispose() { canceled = true; }};
}
