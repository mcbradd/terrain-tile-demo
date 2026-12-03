const layerLabels = {entities:'Entities', contours:'Contours', grid:'Grid', streams:'Streams', scatter:'Scatter', state:'Replay marker'};
function tool(id, label, action, options = {}) {
  return {id, label, action, ...options};
}

export function createXrTools({getState, dispatch, recenter, exit, setDepth, getSelectedLabel} = {}) {
  let view = 'tools';
  let depth = 1.5;

  function read() {
    const state = getState();
    const items = state.selectableItems ?? [];
    const selectionIndex = items.findIndex(item => item.id === state.selectedItem?.id && item.origin === state.selectedItem?.origin);
    const selected = selectionIndex < 0 ? null : items[selectionIndex];
    const label = selected ? getSelectedLabel?.(selected) ?? selected.details?.label ?? selected.id : 'No selection';
    const always = [tool('recenter', 'Recenter', recenter), tool('exit', 'Exit XR', exit)];
    if (view === 'items') {
      function select(offset) {
        const index = selectionIndex < 0 ? (offset === 1 ? 0 : items.length - 1) :
          (selectionIndex + offset + items.length) % items.length;
        dispatch({type:'selection/change', item:items[index]});
      }
      return {title:'Scene items', subtitle:label, detail:selected ? String(selectionIndex + 1) + ' of ' + items.length :
        (items.length ? String(items.length) + ' available' : 'No selectable items'),
      actions:[tool('previous-item', 'Previous item', () => select(-1), {disabled:items.length === 0}),
        tool('next-item', 'Next item', () => select(1), {disabled:items.length === 0}),
        tool('clear-item', 'Clear selection', () => dispatch({type:'selection/change', item:null}), {disabled:!selected}),
        tool('tools', 'Tool controls', () => { view = 'tools'; }), ...always]};
    }
    if (view === 'layers') {
      return {title:'Layers', subtitle:label, detail:'',
        actions:[...Object.entries(layerLabels).map(([overlay, text]) => {
          const enabled = state.overlays?.[overlay] === true;
          return tool(overlay, text, () => dispatch({type:'overlay/change', overlay, value:!enabled}), {pressed:enabled});
        }), tool('tools', 'Tool controls', () => { view = 'tools'; }), ...always]};
    }
    return {title:'Scene tools', subtitle:label, detail:'Fixed table placement',
      actions:[tool('layers', 'Layers', () => { view = 'layers'; }), tool('items', 'Scene items', () => { view = 'items'; }),
        tool('nearer', 'Slate nearer', () => updateDepth(-0.25), {disabled:depth === 1.25}),
        tool('farther', 'Slate farther', () => updateDepth(0.25), {disabled:depth === 2}), ...always]};
  }

  function updateDepth(delta) {
    depth = Math.max(1.25, Math.min(2, depth + delta));
    setDepth(depth);
  }

  function activate(id) {
    const action = read().actions.find(item => item.id === id && !item.disabled);
    if (!action) return false;
    action.action();
    return true;
  }

  return {read, activate};
}
