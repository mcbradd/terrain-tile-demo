import * as THREE from 'three';
import { angularSizeMetres, hitSpatialTarget, SPATIAL_READING, xrSlateLayout } from './xr-slate-layout.js';

const UP = new THREE.Vector3(0, 1, 0);
const PIXELS_PER_METRE = 2300;

function fittedText(context, text, x, y, maxWidth) {
  const characters = [...String(text)];
  let end = characters.length;
  while (end > 0 && context.measureText(characters.slice(0, end).join('') + (end < characters.length ? '…' : '')).width > maxWidth) end -= 1;
  if (end) context.fillText(characters.slice(0, end).join('') + (end < characters.length ? '…' : ''), x, y);
}

function drawSlate(canvas, model, layout, treatment, highlighted) {
  canvas.width = Math.ceil(layout.width * PIXELS_PER_METRE);
  canvas.height = Math.ceil(layout.height * PIXELS_PER_METRE);
  const context = canvas.getContext('2d');
  context.clearRect(0, 0, canvas.width, canvas.height);
  const additive = treatment.blend === 'additive';
  if (treatment.slateFill > 0) {
    context.fillStyle = 'rgba(17, 24, 23, ' + treatment.slateFill + ')';
    context.fillRect(0, 0, canvas.width, canvas.height);
  }
  const left = layout.gap * PIXELS_PER_METRE;
  // Calibrate actual painted capital height against the canvas font metrics.
  context.font = '600 32px system-ui, sans-serif';
  const ascent = context.measureText('H').actualBoundingBoxAscent || 24;
  const textSize = 32 * layout.character * PIXELS_PER_METRE / ascent;
  context.font = '600 ' + textSize + 'px system-ui, sans-serif';
  context.fillStyle = '#effafd';
  context.textBaseline = 'top';
  fittedText(context, model.title, left * 2, left, canvas.width - left * 4);
  context.fillStyle = additive ? '#cfe8eb' : '#b5cfca';
  fittedText(context, model.subtitle, left * 2, left + textSize * 1.15, canvas.width - left * 4);

  layout.targets.forEach((rect, index) => {
    const control = model.actions[index];
    const x = rect.left * PIXELS_PER_METRE;
    const y = rect.top * PIXELS_PER_METRE;
    const width = rect.width * PIXELS_PER_METRE;
    const height = rect.height * PIXELS_PER_METRE;
    const lit = control.id === highlighted;
    context.strokeStyle = lit ? '#ffffcb' : control.pressed ? '#b2f2bb' : additive ? '#a9c9cb' : '#668881';
    context.lineWidth = lit ? 3 : 1.8;
    if (!additive) {
      context.fillStyle = lit ? '#425346' : control.pressed ? '#263f33' : '#202e31';
      context.fillRect(x, y, width, height);
    }
    context.globalAlpha = control.disabled ? 0.45 : 1;
    if (!additive || lit || control.pressed) context.strokeRect(x + 1, y + 1, width - 2, height - 2);
    else {
      context.beginPath();
      context.moveTo(x + 1, y + height / 3);
      context.lineTo(x + 1, y + 1);
      context.lineTo(x + width / 5, y + 1);
      context.stroke();
    }
    context.fillStyle = additive ? '#effafd' : '#f0f5ee';
    context.textBaseline = 'middle';
    fittedText(context, control.label, x + left * 1.6, y + height / 2, width - left * 3.2);
    context.globalAlpha = 1;
  });
}

export function createXrSlate({treatment, tools, onAnchor, document = globalThis.document}) {
  const group = new THREE.Group();
  group.name = 'XR tool slate';
  group.visible = false;
  const canvas = document.createElement('canvas');
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  const panel = new THREE.Mesh(new THREE.PlaneGeometry(1, 1),
    new THREE.MeshBasicMaterial({map:texture, transparent:true, depthWrite:false, toneMapped:false}));
  panel.renderOrder = 10;
  group.add(panel);

  let depth = SPATIAL_READING.defaultDepth;
  let layout;
  let placed = false;
  let validOrigin = true;
  let anchorPosition;
  let anchorOrientation;
  let highlighted = null;
  let viewKey;

  function update() {
    const model = tools.read();
    const key = JSON.stringify([depth, highlighted, model.title, model.subtitle,
      model.actions.map(({id, label, pressed, disabled}) => [id, label, pressed, disabled])]);
    if (key === viewKey) return;
    viewKey = key;
    layout = xrSlateLayout(model.actions, depth);
    panel.scale.set(layout.width, layout.height, 1);
    drawSlate(canvas, model, layout, treatment, highlighted);
    texture.needsUpdate = true;
  }

  function place() {
    if (!anchorPosition || !anchorOrientation) return;
    const forward = new THREE.Vector3(0, 0, -1).applyQuaternion(anchorOrientation);
    forward.y = 0;
    if (forward.lengthSq() < 1e-8) forward.set(0, 0, -1);
    else forward.normalize();
    const right = new THREE.Vector3().crossVectors(forward, UP);
    group.position.copy(anchorPosition).addScaledVector(forward, depth).addScaledVector(right, 0.28);
    group.position.y -= 0.12;
    group.quaternion.setFromAxisAngle(UP, Math.atan2(-forward.x, -forward.z));
    group.visible = true;
    placed = true;
    group.updateMatrixWorld(true);
  }

  function frame(frame, referenceSpace) {
    if (!placed && validOrigin) {
      const viewer = frame.getViewerPose(referenceSpace)?.transform;
      if (viewer) {
        const {position, orientation} = viewer;
        anchorPosition = new THREE.Vector3(position.x, position.y, position.z);
        anchorOrientation = new THREE.Quaternion(orientation.x, orientation.y, orientation.z, orientation.w);
        place();
        onAnchor?.({position:anchorPosition.clone(), orientation:group.quaternion.clone()});
      }
    }
    update();
  }

  function target(input) {
    if (!placed || !group.visible || !layout) return null;
    function localHit(local) {
      return hitSpatialTarget(layout, local.x + layout.width / 2, layout.height / 2 - local.y);
    }
    if (input.direct) {
      const local = group.worldToLocal(new THREE.Vector3(...input.direct));
      if (Math.abs(local.z) <= 0.035) {
        const direct = localHit(local);
        if (direct) return direct;
      }
    }
    if (!input.ray) return null;
    const ray = new THREE.Ray(new THREE.Vector3(...input.ray.origin), new THREE.Vector3(...input.ray.direction).normalize());
    const inverse = group.matrixWorld.clone().invert();
    ray.applyMatrix4(inverse);
    // Only the readable front of the slate can receive interaction.
    if (ray.direction.z >= -1e-6 || ray.origin.z < 0) return null;
    const hit = ray.at(-ray.origin.z / ray.direction.z, new THREE.Vector3());
    return localHit(hit);
  }

  return {
    group, panel, frame, update, target,
    setDepth(next) {
      // Keep both the slate and the terrain anchored to the captured world position.
      angularSizeMetres(next, SPATIAL_READING.characterDegrees);
      if (next < SPATIAL_READING.minDepth || next > SPATIAL_READING.maxDepth) throw new RangeError('Invalid slate depth');
      depth = next;
      if (placed) place();
      update();
    },
    recenter() { placed = false; validOrigin = true; },
    referenceReset() { validOrigin = false; },
    highlight(id) { highlighted = id; update(); },
    select(input) {
      const id = target(input);
      if (!id || !tools.activate(id)) return false;
      update();
      return true;
    },
    dispose() { group.removeFromParent(); texture.dispose(); panel.geometry.dispose(); panel.material.dispose(); },
  };
}
