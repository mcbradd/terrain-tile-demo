import {button, element} from '../components/controls.js';

const POSITION = {
  offscreen:'Outside the visible scene',
  occluded:'Hidden by terrain',
  hidden:'Entities layer is off',
  unavailable:'Scene position unavailable',
};

export function createSelectionAnnotation({inspect, useDimBackdrop}) {
  const details = button('', inspect, {'aria-controls':'workbench-detail','aria-describedby':'wb-selection-position'});
  const position = element('span', {class:'wb-muted',id:'wb-selection-position'});
  const warning = element('span', {class:'wb-muted', id:'wb-selection-backdrop-note'},
    'This illustration can wash out the scene label.');
  const recover = button('Use dim backdrop', () => {
    useDimBackdrop();
    details.focus();
  }, {'aria-describedby':warning.id});
  const backdropHint = element('span', {class:'wb-selection-backdrop',hidden:true}, warning, recover);
  const context = element('div', {class:'wb-selection-context',hidden:true},
    element('span', {class:'wb-muted'}, 'Selected'), details, position, backdropHint);
  const label = element('span', {class:'wb-annotation-label'});
  const anchor = element('div', {class:'wb-annotation-anchor',hidden:true,'aria-hidden':'true'},
    element('span', {class:'wb-annotation-dot'}), element('span', {class:'wb-annotation-leader'}), label);
  const sceneOverlay = element('div', {class:'wb-annotation-overlay','aria-hidden':'true'}, anchor);
  let selection;
  let surface;
  let point;
  let additiveProjection = false;

  function setPosition(value) {
    if (anchor.dataset.position === value) return;
    const status = POSITION[value] ?? '';
    position.textContent = status;
    anchor.dataset.position = value;
    anchor.hidden = value !== 'in-view';
  }

  function update({item,activeSurfaceId,supported,showPosition,entities,additive,backdrop}) {
    const visible = !!item && supported;
    const recovery = visible && entities && additive && !!backdrop && backdrop !== 'dim';
    if (context.hidden === visible) context.hidden = !visible;
    if (backdropHint.hidden === recovery) backdropHint.hidden = !recovery;
    additiveProjection = additive;
    anchor.toggleAttribute('data-additive',additive);
    if (surface !== activeSurfaceId) {
      surface = activeSurfaceId;
      setPosition('');
    }
    if (selection !== item) {
      selection = item;
      const name = item?.details?.name ?? item?.id ?? '';
      details.textContent = name;
      details.setAttribute('aria-label', 'Inspect selected feature: ' + name);
      label.textContent = name;
      setPosition('');
    }
    if (!item || !showPosition) setPosition('');
    else if (!entities) setPosition('hidden');
  }

  function project(projection,canvas,usable) {
    if (!projection || projection.status !== 'in-view') {
      setPosition(projection?.status ?? 'unavailable');
      return;
    }
    const x = projection.x * canvas.width;
    const y = projection.y * canvas.height;
    const left = usable.left - canvas.left, right = left + usable.width;
    const top = usable.top - canvas.top, bottom = top + usable.height;
    if (x < left + 7 || x > right - 7 || y < top + 7 || y > bottom - 7) {
      setPosition('offscreen');
      return;
    }
    const offset = additiveProjection ? 52 : 24;
    // Prefer space away from the terrain centre, then use the side with room to keep the label visible.
    const roomRight = right - x, roomLeft = x - left;
    const roomBelow = bottom - y, roomAbove = y - top;
    const east = Math.min(roomRight,roomLeft) >= offset + 110 ? projection.preferEast : roomRight >= roomLeft;
    const below = Math.min(roomBelow,roomAbove) >= offset + 30 ? projection.preferBelow : roomBelow >= roomAbove;
    const maxWidth = Math.max(0, Math.floor((east ? right - x : x - left) - offset - 12));
    const next = [Math.round(x),Math.round(y),east,below,maxWidth];
    if (!point || next.some((value,index) => value !== point[index])) {
      point = next;
      anchor.style.setProperty('--anchor-x', next[0] + 'px');
      anchor.style.setProperty('--anchor-y', next[1] + 'px');
      anchor.style.setProperty('--anchor-label-width', maxWidth + 'px');
      anchor.toggleAttribute('data-west', !east);
      anchor.toggleAttribute('data-below', below);
    }
    setPosition('in-view');
  }

  return {context, sceneOverlay, update, project, details};
}
