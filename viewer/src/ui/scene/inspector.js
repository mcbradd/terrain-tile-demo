import {button, element, status} from '../components/controls.js';

export function createSelectionInspector(onSelect,onInspect,{loadPreview}={}) {
  const selection = element('div', {class: 'wb-selection'});
  const announcement = element('div',{class:'wb-visually-hidden',role:'status','aria-atomic':'true'});
  const list = element('ul', {class: 'wb-item-list', 'aria-label': 'Selectable features', tabindex: -1});
  const section = element('details', {class: 'wb-scene-items'}, element('summary', {}, 'Scene items'), list, selection, announcement);
  let currentItems;
  let currentItem;
  let currentNotice;
  let controls = [];
  let currentVisible;
  let previewAbort;
  let generation = 0;
  let disposed = false;

  function cancelPreview() {
    generation++;
    previewAbort?.abort();
    previewAbort = null;
  }

  function showPreview(container, selected, visible) {
    const unavailable = () => container.replaceChildren(element('p', {class:'wb-muted'}, 'Preview unavailable'));
    if (!visible) { unavailable(); return; }
    const token = generation;
    previewAbort = new AbortController();
    const signal = previewAbort.signal;
    const active = () => !disposed && !signal.aborted && generation === token;
    container.replaceChildren(element('p', {class:'wb-muted'}, 'Loading preview...'));
    Promise.resolve().then(() => active() ? (selected.details?.preview ??
      (selected.origin === 'public' && loadPreview ? loadPreview(selected,{signal}) : null)) : null)
      .then(preview => {
        if (!active()) return;
        if (!preview?.url || typeof preview.alt !== 'string' || !preview.alt.trim()) { unavailable(); return; }
        let url;
        try { url = new URL(preview.url,document.baseURI); }
        catch { unavailable(); return; }
        if (!['http:','https:'].includes(url.protocol) || url.origin !== location.origin || url.username || url.password) {
          unavailable(); return;
        }
        const picture = element('img', {alt:preview.alt, width:240, height:140, decoding:'async'});
        picture.addEventListener('load', () => {
          if (!active()) return;
          container.replaceChildren(picture,
            typeof preview.caption === 'string' && preview.caption.trim()
              ? element('figcaption',{},preview.caption) : '');
        }, {once:true});
        picture.addEventListener('error', () => { if (active()) unavailable(); }, {once:true});
        signal.addEventListener('abort', () => picture.removeAttribute('src'), {once:true});
        picture.src = url.href;
      }).catch(() => { if (active()) unavailable(); });
  }

  function update(items, selected, notice, {visible=true}={}) {
    if (disposed) return;
    if (items !== currentItems) {
      const active = controls.find(({control}) => control === document.activeElement)?.item;
      currentItems = items;
      controls = items.filter(item => !item.aliasOf).map(item => ({item,
        control: button(item.listLabel ?? item.details?.name ?? item.id, () => onSelect(item))}));
      list.replaceChildren(...controls.map(({control}) => element('li', {}, control)));
      if (controls.length === 0) list.append(element('li', {class: 'wb-muted'}, 'No selectable features'));
      if (active) {
        const restored = controls.find(({item}) => item.id === active.id && item.origin === active.origin)?.control;
        (restored ?? list).focus();
      }
    }
    for (const {item, control} of controls) control.setAttribute('aria-pressed', String(selected === item ||
      (selected?.origin === item.origin && (selected.aliasOf ?? selected.id) === item.id)));
    if (selected === currentItem && notice === currentNotice && visible === currentVisible) return;
    const cue = visible ? (selected ? 'Selected '+(selected.details?.name ?? selected.id) : notice ? 'Feature selection unavailable' : '') : '';
    if (announcement.textContent !== cue) announcement.textContent = cue;
    cancelPreview();
    currentVisible = visible;
    currentItem = selected;
    currentNotice = notice;
    if (!selected) {
      selection.replaceChildren(notice ? status('unavailable', 'Selection unavailable in this context') : '');
      return;
    }
    const details = selected.details ?? {};
    const facts = [['Type', details.type ?? 'Unavailable'], ['Coordinates', details.coordinates ?? 'Unavailable'], ['Source', details.source ?? 'Not recorded'], ['Age', details.age ?? 'Not recorded']];
    const rows = facts.filter(([, value]) => typeof value === 'string' && value.length > 0)
      .flatMap(([label, value]) => [element('dt', {}, label), element('dd', {}, value)]);
    const preview = element('figure',{class:'wb-selection-preview','aria-label':'Feature preview'});
    const technical = Array.isArray(details.technicalFacts) ? details.technicalFacts.filter(row =>
      Array.isArray(row) && row.length === 2 && typeof row[0] === 'string' && row[0].trim() &&
      ['string','number'].includes(typeof row[1]) && String(row[1]).trim()) : [];
    const disclosure = technical.length ? element('details',{class:'wb-selection-technical'},
      element('summary',{},'Technical details'), element('dl',{},...technical.flatMap(([label,value]) =>
        [element('dt',{},label),element('dd',{},String(value))]))) : '';
    selection.replaceChildren(element('h3',{tabindex:-1},details.name ?? selected.id), preview,
      rows.length > 0 ? element('dl',{},...rows) : element('p',{class:'wb-muted'},'Feature details are unavailable.'),
      details.assetId && onInspect ? button('Inspect asset',()=>onInspect(selected)) : '', disclosure);
    showPreview(preview,selected,visible);
  }
  return {element: section, update, dispose() { disposed = true; cancelPreview(); }, focusSelection() {
    section.open = true;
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
