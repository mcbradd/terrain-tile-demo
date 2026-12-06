import * as THREE from 'three';

const FIT_DURATION_MS = 600;

export function createTerrainView({viewer, canvas, resetView, defaultView, releaseSelectionForPan}) {
  const {camera,controls} = viewer;
  let mode = 'perspective';
  let north = false;
  let previousPerspective;
  let fitFrame;
  let previousMaxDistance;
  const Z = new THREE.Vector3(0,0,-1);
  // Selection uses taps; the workbench rejects drags before picking.
  const touchActions = {select:THREE.TOUCH.ROTATE,orbit:THREE.TOUCH.ROTATE,pan:THREE.TOUCH.PAN};
  controls.touches.ONE = touchActions.select;

  function cancelFit() {
    if (fitFrame === undefined) return;
    cancelAnimationFrame(fitFrame);
    fitFrame = undefined;
    controls.maxDistance = Math.max(previousMaxDistance,camera.position.distanceTo(controls.target));
  }

  const panDelta = new THREE.Vector2();
  function startInteraction() {
    cancelFit();
    panDelta.set(0,0);
  }
  controls.acceptPan = (x,y) => {
    if (x === 0 && y === 0) return false;
    if (viewer.selectedItem) {
      panDelta.x += x;
      panDelta.y += y;
      if (panDelta.lengthSq() <= 25) return false;
    }
    releaseSelectionForPan();
    return true;
  };
  controls.addEventListener('start',startInteraction);
  canvas.addEventListener('webglcontextlost',cancelFit);

  function setNorth() {
    camera.up.set(0,1,0);
    const distance = camera.position.distanceTo(controls.target);
    const delta = camera.position.clone().sub(controls.target);
    const radial = Math.hypot(delta.x,delta.z);
    if (radial > 1e-5) {
      delta.x = 0;
      delta.z = -radial;
      camera.position.copy(controls.target).add(delta.setLength(distance));
    }
    controls.update();
  }

  function orient() {
    if (mode === 'top') {
      camera.up.set(0,1,0);
      const depth = camera.position.distanceTo(controls.target);
      // A near-vertical orbit retains OrbitControls' polar representation and north-facing projection.
      camera.position.copy(controls.target).add(new THREE.Vector3(0,depth,-0.004*depth));
      controls.maxPolarAngle = 0.006;
      controls.minPolarAngle = 0.003;
      controls.enableRotate = false;
      controls.update();
    } else {
      controls.minPolarAngle = THREE.MathUtils.degToRad(5);
      controls.maxPolarAngle = THREE.MathUtils.degToRad(80);
      controls.enableRotate = true;
      if (previousPerspective) {
        controls.target.copy(previousPerspective.target);
        camera.position.copy(previousPerspective.position);
        previousPerspective = null;
      }
      if (north) setNorth();
      else controls.update();
    }
  }

  function fit(rect,{canvasRect,margin,deliberate=false,reducedMotion=false}) {
    cancelFit();
    if (viewer.selectedItem) return;
    if (!viewer.tile || rect.width <= margin*2 || rect.height <= margin*2) return;
    const {tile,exaggeration} = viewer;
    const radius = tile.extent_m / (2 * tile.table.scale);
    const height = Math.min(1.2,(tile.height.max - tile.height.min) * exaggeration / tile.table.scale);
    const target = new THREE.Vector3(0,height/2,0);
    const direction = camera.position.clone().sub(target);
    if (direction.lengthSq() === 0) direction.set(0,1,1);
    if (mode === 'top') direction.set(0,1,-0.004);
    direction.normalize();

    const shifts = {x:(canvasRect.left + canvasRect.width/2) - (rect.left + rect.width/2),
      y:(canvasRect.top + canvasRect.height/2) - (rect.top + rect.height/2)};
    const probe = camera.clone(false);
    probe.setViewOffset(canvasRect.width,canvasRect.height,shifts.x,shifts.y,canvasRect.width,canvasRect.height);
    const left = rect.left - canvasRect.left + margin, right = left + rect.width - 2*margin;
    const top = rect.top - canvasRect.top + margin, bottom = top + rect.height - 2*margin;
    const corners = [-radius,radius].flatMap(x => [-radius,radius].flatMap(z =>
      [0.01,height+0.01].map(y => new THREE.Vector3(x,y,z))));
    function fits(distance) {
      probe.position.copy(target).addScaledVector(direction,distance);
      probe.lookAt(target);
      probe.updateMatrixWorld();
      return corners.every(corner => {
        const position = corner.clone().project(probe);
        const x = (position.x+1)*canvasRect.width/2, y = (1-position.y)*canvasRect.height/2;
        return position.z > -1 && position.z < 1 && x >= left && x <= right && y >= top && y <= bottom;
      });
    }
    let near = controls.minDistance;
    let far = Math.min(camera.far * 0.8, 10);
    if (fits(far)) for (let i = 0; i < 18; i += 1) {
      const mid = (near+far)/2;
      if (fits(mid)) far = mid;
      else near = mid;
    }
    const position = target.clone().addScaledVector(direction,far);
    const maxDistance = Math.max(3,far);
    const startPosition = camera.position.clone();
    const startTarget = controls.target.clone();
    const startX = camera.view?.enabled ? camera.view.offsetX : 0;
    const startY = camera.view?.enabled ? camera.view.offsetY : 0;

    function apply(progress) {
      camera.position.lerpVectors(startPosition,position,progress);
      controls.target.lerpVectors(startTarget,target,progress);
      const x = THREE.MathUtils.lerp(startX,shifts.x,progress);
      const y = THREE.MathUtils.lerp(startY,shifts.y,progress);
      camera.setViewOffset(canvasRect.width,canvasRect.height,x,y,canvasRect.width,canvasRect.height);
      controls.update();
    }

    // Clear orbit momentum so it cannot carry into the programmed fit.
    const damping = controls.enableDamping;
    controls.enableDamping = false;
    controls.update();
    camera.position.copy(startPosition);
    controls.target.copy(startTarget);
    controls.enableDamping = damping;

    if (!deliberate || reducedMotion) {
      controls.maxDistance = maxDistance;
      apply(1);
      return;
    }

    previousMaxDistance = controls.maxDistance;
    controls.maxDistance = Math.max(maxDistance,previousMaxDistance);
    const start = performance.now();
    function tick(now) {
      const elapsed = THREE.MathUtils.clamp((now-start)/FIT_DURATION_MS,0,1);
      if (elapsed === 1) {
        fitFrame = undefined;
        controls.maxDistance = maxDistance;
        apply(1);
        return;
      }
      apply(THREE.MathUtils.smoothstep(elapsed,0,1));
      fitFrame = requestAnimationFrame(tick);
    }
    fitFrame = requestAnimationFrame(tick);
  }

  function step({action,pan}) {
    const offset = camera.position.clone().sub(controls.target);
    if (action.startsWith('zoom')) {
      const scale = action === 'zoom-in' ? 0.9 : 1.1;
      camera.position.copy(controls.target).add(offset.setLength(THREE.MathUtils.clamp(offset.length()*scale,
        controls.minDistance,controls.maxDistance)));
    } else if (pan || mode === 'top') {
      const stride = 0.055 * offset.length();
      const direction = action === 'left' ? [-1,0] : action === 'right' ? [1,0] : action === 'up' ? [0,1] : [0,-1];
      const right = new THREE.Vector3(1,0,0).applyQuaternion(camera.quaternion).setY(0).normalize();
      const forward = Z.clone().applyQuaternion(camera.quaternion).setY(0).normalize();
      const delta = right.multiplyScalar(stride*direction[0]).addScaledVector(forward,stride*direction[1]);
      controls.target.add(delta);
      camera.position.add(delta);
    } else {
      const orbital = new THREE.Spherical().setFromVector3(offset);
      if (action === 'left' || action === 'right') orbital.theta += action === 'left' ? 0.09 : -0.09;
      else orbital.phi = THREE.MathUtils.clamp(orbital.phi + (action === 'up' ? -0.06 : 0.06),
        controls.minPolarAngle,controls.maxPolarAngle);
      camera.position.copy(controls.target).add(new THREE.Vector3().setFromSpherical(orbital));
    }
    controls.update();
  }

  function reset() {
    mode = 'perspective';
    north = false;
    previousPerspective = null;
    const damping = controls.enableDamping;
    controls.enableDamping = false;
    controls.update();
    camera.clearViewOffset();
    orient();
    resetView(camera,controls,defaultView);
    controls.enableDamping = damping;
  }

  // Width of a plane parallel to the viewport through its focal point, expressed in source metres.
  // Perspective means the same length does not hold across the entire terrain surface.
  function readScale(cssHeight) {
    const sourceScale = viewer.tile?.table.scale;
    if (!(sourceScale > 0) || !(cssHeight > 0)) return null;
    const depth = camera.position.distanceTo(controls.target);
    const metresPerPixel = 2 * depth * Math.tan(THREE.MathUtils.degToRad(camera.getEffectiveFOV()) / 2)
      * sourceScale / cssHeight;
    if (!Number.isFinite(metresPerPixel) || metresPerPixel <= 0) return null;
    const target = 90 * metresPerPixel;
    const magnitude = 10 ** Math.floor(Math.log10(target));
    const step = [5,2,1].find(value => value * magnitude <= target);
    const metres = step * magnitude;
    return {metres,pixels:Math.round(metres/metresPerPixel)};
  }

  return {fit, cancelFit, readScale, dispose() {
    cancelFit();
    controls.removeEventListener('start',startInteraction);
    delete controls.acceptPan;
    canvas.removeEventListener('webglcontextlost',cancelFit);
  }, view(action) {
    cancelFit();
    if (action.type === 'step' && !action.action.startsWith('zoom') && (action.pan || mode === 'top')) {
      releaseSelectionForPan();
    }
    const selectedTarget = viewer.selectedItem ? controls.target.clone() : null;
    if (action.type === 'orientation' && action.value !== mode) {
      if (action.value === 'top') previousPerspective = {target:controls.target.clone(),position:camera.position.clone()};
      mode = action.value;
      orient();
    } else if (action.type === 'north-up') {
      north = action.enabled;
      if (north) setNorth();
      else if (mode === 'perspective') resetView(camera,controls,defaultView);
    } else if (action.type === 'reset') reset();
    else if (action.type === 'touch-mode' && Object.hasOwn(touchActions,action.value)) {
      controls.touches.ONE = touchActions[action.value];
    } else if (action.type === 'step') step(action);
    if (selectedTarget) {
      camera.position.add(selectedTarget.clone().sub(controls.target));
      controls.target.copy(selectedTarget);
      controls.update();
    }
  }};
}
