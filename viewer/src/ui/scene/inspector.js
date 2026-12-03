import {button, element, status} from '../components/controls.js';

export function createSelectionInspector(onSelect,onInspect) {
  const selection = element('div', {class: 'wb-selection', role: 'status'});
  const list = element('ul', {class: 'wb-item-list', 'aria-label': 'Selectable features', tabindex: -1});
  const section = element('section', {class: 'wb-layer-list'}, element('h2', {}, 'Features'), list, selection);
  let currentItems;
  let currentItem;
  let currentNotice;
  let controls = [];

  function update(items, selected, notice) {
    if (items !== currentItems) {
      const active = controls.find(({control}) => control === document.activeElement)?.item;
      currentItems = items;
      controls = items.map(item => ({item, control: button(item.details?.name ?? item.id, () => onSelect(item))}));
      list.replaceChildren(...controls.map(({control}) => element('li', {}, control)));
      if (controls.length === 0) list.append(element('li', {class: 'wb-muted'}, 'No selectable features'));
      if (active) {
        const restored = controls.find(({item}) => item.id === active.id && item.origin === active.origin)?.control;
        (restored ?? list).focus();
      }
    }
    for (const {item, control} of controls) control.setAttribute('aria-pressed', String(selected === item));
    if (selected === currentItem && notice === currentNotice) return;
    currentItem = selected;
    currentNotice = notice;
    if (!selected) {
      selection.replaceChildren(notice ? status('unavailable', 'Selection unavailable in this context') : '');
      return;
    }
    const details = selected.details ?? {};
    const facts = [['Type', details.type], ['Coordinates', details.coordinates], ['Source', details.source], ['Age', details.age]];
    const rows = facts.filter(([, value]) => typeof value === 'string' && value.length > 0)
      .flatMap(([label, value]) => [element('dt', {}, label), element('dd', {}, value)]);
    selection.replaceChildren(element('h3',{tabindex:-1},details.name ?? selected.id),
      rows.length > 0 ? element('dl',{},...rows) : element('p',{class:'wb-muted'},'Feature details are unavailable.'),
      details.assetId && onInspect ? button('Inspect asset',()=>onInspect(selected)) : '');
  }
  return {element: section, update, focusSelection() {
    (selection.querySelector('h3') ?? list).focus();
  }};
}

const TONES = ['success', 'warning', 'failure', 'unavailable', 'loading', 'neutral'];

export function createEvidenceStatus(fallback) {
  let tone = 'unavailable';
  let label = fallback;
  let detail = '';
  const badge = status(tone, label);
  const [mark, text] = badge.children;
  return {element:badge, update(value) {
    const available = TONES.includes(value?.tone) && typeof value.label === 'string' && value.label;
    const nextTone = available ? value.tone : 'unavailable';
    const nextLabel = available ? value.label : fallback;
    const nextDetail = available && typeof value.detail === 'string' ? value.detail : '';
    if (tone === nextTone && label === nextLabel && detail === nextDetail) return;
    const next = status(nextTone, nextLabel, nextDetail);
    if (tone !== nextTone) {
      badge.className = next.className;
      mark.textContent = next.firstElementChild.textContent;
    }
    if (label !== nextLabel) text.textContent = nextLabel;
    if (detail !== nextDetail) badge.lastChild.replaceWith(next.lastChild);
    tone = nextTone;
    label = nextLabel;
    detail = nextDetail;
  }};
}
