export function element(tag, attributes = {}, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) {
    if (value === true) node.setAttribute(name, '');
    else if (value != null && value !== false) node.setAttribute(name, String(value));
  }
  node.append(...children);
  return node;
}

export function button(label, onClick, {variant = 'quiet', ...attributes} = {}) {
  const node = element('button', {type: 'button', class: `wb-button wb-button--${variant}`, ...attributes}, label);
  if (onClick) node.addEventListener('click', onClick);
  return node;
}

export function choices(label, name, options, value, onChange) {
  const fieldset = element('fieldset', {class: 'wb-choices'});
  const rows = element('div', {class: 'wb-choice-options'});
  const inputs = options.map(([key, title, icon]) => {
    const input = element('input', {name, type: 'radio', value: key, 'aria-label': icon ? title : null});
    input.addEventListener('change', () => { if (input.checked) onChange(input.value); });
    rows.append(element('label', {class: 'wb-choice', title: icon ? title : null}, input, element('span', {}, icon ?? title)));
    return input;
  });
  const setValue = next => { for (const input of inputs) input.checked = input.value === next; };
  setValue(value);
  fieldset.append(element('legend', {}, label), rows);
  return {element: fieldset, setValue};
}

export function checkRow(label, key, onChange) {
  const input = element('input', {type: 'checkbox', value: key});
  input.addEventListener('change', () => onChange(key, input.checked));
  const swatch = element('span', {class: `wb-layer-swatch wb-layer-swatch--${key}`, 'aria-hidden': 'true'});
  return {input, element: element('label', {class: 'wb-check-row'}, swatch, element('span', {}, label), input)};
}

export function selectField(label, options, initial, onChange) {
  const select = element('select',{class:'wb-select','aria-label':label});
  for (const [value, title] of options) select.append(element('option', {value}, title));
  select.value = initial;
  select.addEventListener('change', () => onChange(select.value));
  return {select, element: element('label', {class: 'wb-field'}, element('span', {}, label), select)};
}

const MARKS = {success: '✓', warning: '!', failure: '×', unavailable: '—', loading: '…', neutral: '•'};

export function status(tone, label, detail) {
  const name = Object.hasOwn(MARKS, tone) ? tone : 'neutral';
  return element('span', {class: `wb-status wb-status--${name}`},
    element('span', {class: 'wb-status-mark', 'aria-hidden': 'true'}, MARKS[name]),
    element('span', {}, label), detail ? element('span', {class: 'wb-status-detail'}, detail) : '');
}

export function hashDisclosure(digest) {
  const summary = element('summary', {}, 'Show full digest ', element('code', {}, `${digest.slice(0, 10)}…`));
  return element('details', {class: 'wb-disclosure'}, summary, element('code', {class: 'wb-full-hash'}, digest));
}
