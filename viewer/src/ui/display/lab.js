import {button, element, selectField} from '../components/controls.js';
import {DISPLAY_BACKDROPS, DISPLAY_RECIPES, displayTreatment} from './recipes.js';
import {XR_MODES} from './xr-session.js';

const blendLabels = {opaque:'Opaque', 'alpha-blend':'Alpha blend', additive:'Additive'};

export function createDisplayLab({dispatch, onTreatment}) {
  const recipeSelect = selectField('Display preview', DISPLAY_RECIPES.map(({id,label}) => [id,label]), 'flat-opaque',
    value => dispatch({type:'display/preview', value}));
  const description = element('p', {class:'wb-muted'});
  const source = element('p', {class:'wb-muted', role:'status'});
  let backdrop = null;
  let last;
  let state;
  let active;
  function setBackdrop(value) {
    backdrop = value;
    update(state);
  }
  const backdropSelect = selectField('Checkerboard backdrop', DISPLAY_BACKDROPS.map(({id,label}) => [id,label]), 'bright', setBackdrop);
  backdropSelect.element.hidden = true;
  const root = element('section', {class:'wb-display-lab', 'aria-label':'Display lab'},
    recipeSelect.element, backdropSelect.element, description, source);

  function update(next) {
    state = next;
    const preview = displayTreatment({displayPreview:state.displayPreview}, backdrop);
    active = displayTreatment(state, backdrop);
    recipeSelect.select.value = preview.recipe.id;
    backdropSelect.element.hidden = !preview.backdrop;
    if (preview.backdrop) backdropSelect.select.value = preview.backdrop;
    description.textContent = preview.recipe.description + (preview.backdrop ? ' Four-tone grayscale checkerboard.' : '');
    source.textContent = active.source === 'runtime'
      ? 'Actual XR display · ' + blendLabels[active.treatment.blend] + '. Preview resumes on exit.'
      : 'Screen preview · Physical display properties unmeasured.';
    const key = [active.source, active.recipe?.id, active.backdrop, active.treatment.blend].join('/');
    if (key !== last) {
      last = key;
      onTreatment?.(active);
    }
  }
  return {element:root, update, setBackdrop, getTreatment:() => active};
}

export function createXrEntryControls(controller, {fixture = false} = {}) {
  const title = element('h3', {}, 'Immersive view');
  const notice = element('p', {id:'wb-xr-notice', class:'wb-muted'},
    fixture ? 'Simulated WebXR · Physical performance unmeasured.' : 'Experimental WebXR · Physical use unverified.');
  const message = element('p', {id:'wb-xr-status', class:'wb-muted', role:'status'});
  const support = element('output', {id:'wb-xr-support', role:'status', 'aria-label':'Current VR / AR support',
    style:'display:block;padding:0.65rem;border:1px solid currentColor;border-radius:0.35rem'});
  const supportField = element('div', {class:'wb-field'},
    element('strong', {}, 'Current VR / AR support'), support);
  const modes = XR_MODES.map(mode => ({...mode, control:button(mode.label, () => {
    lastEntry = mode.id;
    void controller.enter(mode.id);
  }, {'aria-describedby':'wb-xr-notice wb-xr-status', 'data-xr-entry':mode.id})}));
  let lastEntry = modes[0].id;
  let ready = true;
  const check = button('Check support again', () => void controller.probe(), {'aria-describedby':'wb-xr-support wb-xr-status'});
  const exit = button('Exit immersive view', () => void controller.exit(), {variant:'primary'});
  const recenter = button('Recenter', () => controller.recenter());
  const group = element('div', {class:'wb-display-actions'}, ...modes.map(mode => mode.control), check, recenter, exit);
  const controls = element('section', {class:'wb-display-entry', tabindex:'-1', 'aria-label':'Immersive view'},
    title, notice, message, supportField, group);
  function update(status) {
    const active = status.phase === 'active';
    const transitioning = status.phase === 'requesting' || status.phase === 'ending';
    support.textContent = ['VR', 'AR'].map((label, index) => {
      const available = status.available[XR_MODES[index].id];
      const value = status.phase === 'checking' ? 'Checking…' : available === true ? 'Available' :
        available === false || status.phase === 'unsupported' ? 'Unavailable' : 'Not confirmed';
      return label + ': ' + value;
    }).join(' · ');
    const supported = modes.filter(({id}) => status.available[id] === true);
    for (const {id, control} of modes) {
      control.hidden = active || transitioning || status.available[id] !== true;
      control.disabled = !ready;
    }
    const summary = [];
    if (active) {
      summary.push('Actual blend: ' + blendLabels[status.blend] + '.');
      if (status.inputs?.available) summary.push(status.inputs.labels.join(', ') + '.');
      else if (status.inputs) summary.push('No supported action input tracked.', status.inputs.fallback);
      if (status.referenceSpace) summary.push('Placement uses the ' +
        (status.referenceSpace === 'local-floor' ? 'local floor origin.' : 'local tracking origin.') + ' Room surfaces unverified.');
    }
    if (status.message) summary.push(status.message);
    if (!active && supported.length && !ready) summary.push('Immersive placement is available after terrain settles.');
    if (!active && !transitioning && supported.length === 1) {
      summary.push(supported[0].id === 'immersive-vr' ? 'Immersive AR unavailable.' : 'Immersive VR unavailable.');
    }
    message.textContent = summary.join(' ');
    check.hidden = active || transitioning;
    check.disabled = status.phase === 'checking';
    check.setAttribute('aria-busy', String(status.phase === 'checking'));
    exit.hidden = !active && status.phase !== 'requesting' && status.phase !== 'ending';
    exit.disabled = status.phase === 'ending';
    exit.textContent = status.phase === 'requesting' ? 'Cancel entry' : 'Exit immersive view';
    recenter.hidden = !active || !status.recenterAvailable;
  }
  const unsubscribe = controller.subscribe(update);

  return {
    element:controls,
    setReady(next) { if (ready !== next) {ready = next; update(controller.getStatus());} },
    focusEntry() {
      const entry = modes.find(mode => mode.id === lastEntry && !mode.control.hidden) ??
        modes.find(mode => !mode.control.hidden);
      (entry?.control ?? (!check.hidden ? check : controls)).focus();
    },
    destroy:unsubscribe,
  };
}

export function createXrOverlay() {
  const root = element('div', {class:'wb-xr-overlay'});
  const tools = element('section', {class:'wb-xr-mirror', 'aria-label':'Immersive tool controls', hidden:true});
  tools.addEventListener('beforexrselect', event => event.preventDefault());
  root.append(tools);
  return {root, tools};
}

export function mountXrToolMirror(root, {tools, onActivate, onHighlight, treatment}) {
  const title = element('h2', {});
  const selection = element('p', {role:'status'});
  const list = element('div', {class:'wb-display-actions'});
  root.dataset.blend = treatment.blend;
  root.replaceChildren(title, selection, list);
  root.hidden = false;
  let key;
  function update() {
    const model = tools.read();
    const next = JSON.stringify([model.title, model.subtitle, model.detail,
      model.actions.map(({id, label, pressed, disabled}) => [id,label,pressed,disabled])]);
    if (next === key) return;
    key = next;
    const focused = document.activeElement?.dataset?.xrTool;
    title.textContent = model.title;
    selection.textContent = [model.subtitle, model.detail].filter(Boolean).join(' · ');
    const nodes = model.actions.map(action => {
      const control = button(action.label, () => onActivate(action.id), {
        'data-xr-tool':action.id, 'aria-pressed':typeof action.pressed === 'boolean' ? String(action.pressed) : null,
        disabled:action.disabled === true,
      });
      control.addEventListener('focus', () => onHighlight?.(action.id));
      control.addEventListener('blur', () => onHighlight?.(null));
      return control;
    });
    list.replaceChildren(...nodes);
    if (focused) (nodes.find(node => node.dataset.xrTool === focused && !node.disabled) ??
      nodes.find(node => !node.disabled))?.focus();
  }
  update();
  return {update, destroy() { root.hidden = true; root.replaceChildren(); delete root.dataset.blend; }};
}
