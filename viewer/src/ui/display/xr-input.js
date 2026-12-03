const screenModes = new Set(['screen', 'transient-pointer']);

function sourceKind(source) {
  if (source?.targetRayMode === 'tracked-pointer') return source.hand ? 'hand' : 'ray';
  if (screenModes.has(source?.targetRayMode)) return 'screen';
  return null;
}

export function describeXrInputs(sources, desktop = {}, domOverlay = false) {
  const present = new Set(Array.from(sources ?? [], sourceKind));
  const capabilities = {
    finePointer: domOverlay && desktop.finePointer === true,
    coarsePointer: domOverlay && desktop.coarsePointer === true,
    keyboard: domOverlay && desktop.keyboard === true,
    touch: present.has('screen') || (domOverlay && desktop.touch === true),
    ray: present.has('ray'),
    hand: present.has('hand'),
  };
  const labels = [
    capabilities.ray && 'Controller ray',
    capabilities.hand && 'Hand select',
    capabilities.keyboard && 'Keyboard controls',
    present.has('screen') && 'Screen select',
    (capabilities.finePointer || capabilities.coarsePointer || capabilities.touch && !present.has('screen')) && 'Pointer controls',
  ].filter(Boolean);
  return {capabilities, labels, available:labels.length > 0,
    fallback: domOverlay ? 'Use the visible tool buttons or another available input.' :
      'Use another supported input or leave immersive view with the runtime’s exit control.'};
}

function coordinates(vector) {
  const xyz = [vector?.x, vector?.y, vector?.z];
  return xyz.every(Number.isFinite) ? xyz : null;
}

// WebXR pose transforms are rigid, and target rays point down their own negative Z.
function forwardVector(rotation) {
  const x = rotation?.x, y = rotation?.y, z = rotation?.z, w = rotation?.w;
  const length = Math.hypot(x, y, z, w);
  if (!Number.isFinite(length) || length < 0.00001) return null;
  return [-2 * (x * z + w * y), 2 * (w * x - y * z), 2 * (x * x + y * y) - length * length]
    .map(channel => channel / (length * length));
}

export function xrSelectTarget(event, referenceSpace) {
  const source = event?.inputSource;
  const kind = sourceKind(source);
  if (event?.type !== 'select' || !kind || !event.frame || !referenceSpace) return null;
  let direct = null;
  if (kind === 'hand') {
    const indexTip = source.hand.get?.('index-finger-tip');
    if (indexTip && typeof event.frame.getJointPose === 'function') {
      direct = coordinates(event.frame.getJointPose(indexTip, referenceSpace)?.transform?.position);
    }
  }
  const rayPose = source.targetRaySpace && event.frame.getPose?.(source.targetRaySpace, referenceSpace);
  const origin = coordinates(rayPose?.transform?.position);
  const direction = forwardVector(rayPose?.transform?.orientation);
  const ray = origin && direction ? {origin, direction} : null;
  return direct || ray ? {kind, direct, ray} : null;
}

export function bindXrSelect({session, referenceSpace, signal, select}) {
  const onSelect = (event) => {
    if (!Array.from(session.inputSources ?? []).includes(event.inputSource)) return;
    try {
      const target = xrSelectTarget(event, referenceSpace);
      if (target) select(target);
    } catch (error) {
      if (!(error instanceof DOMException) || error.name !== 'InvalidStateError') throw error;
      // A pose becomes inaccessible when the runtime loses tracking during the event.
    }
  };
  session.addEventListener('select', onSelect, {signal});
  return () => session.removeEventListener('select', onSelect);
}
