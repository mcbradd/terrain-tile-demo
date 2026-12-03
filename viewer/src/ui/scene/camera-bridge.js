import * as THREE from 'three';

export function createTerrainView({viewer, canvas, resetView, defaultView}) {
  const {camera,controls} = viewer;
  let mode = 'perspective';
  let north = false;
  let previousPerspective;
  const Z = new THREE.Vector3(0,0,-1);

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

  function fit(rect,{canvasRect,margin}) {
    if (!viewer.tile || rect.width <= margin*2 || rect.height <= margin*2) return;
    const {tile,exaggeration} = viewer;
    const radius = tile.extent_m / (2 * tile.table.scale);
    const height = Math.min(1.2,(tile.height.max - tile.height.min) * exaggeration / tile.table.scale);
    const target = new THREE.Vector3(0,height/2,0);
    controls.target.copy(target);
    const direction = camera.position.clone().sub(target);
    if (direction.lengthSq() === 0) direction.set(0,1,1);
    if (mode === 'top') direction.set(0,1,-0.004);
    direction.normalize();

    const shifts = {x:(canvasRect.left + canvasRect.width/2) - (rect.left + rect.width/2),
      y:(canvasRect.top + canvasRect.height/2) - (rect.top + rect.height/2)};
    camera.setViewOffset(canvasRect.width,canvasRect.height,shifts.x,shifts.y,canvasRect.width,canvasRect.height);
    const left = rect.left - canvasRect.left + margin, right = left + rect.width - 2*margin;
    const top = rect.top - canvasRect.top + margin, bottom = top + rect.height - 2*margin;
    const corners = [-radius,radius].flatMap(x => [-radius,radius].flatMap(z =>
      [0.01,height+0.01].map(y => new THREE.Vector3(x,y,z))));
    function fits(distance) {
      camera.position.copy(target).addScaledVector(direction,distance);
      camera.lookAt(target);
      camera.updateMatrixWorld();
      return corners.every(corner => {
        const position = corner.clone().project(camera);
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
    controls.maxDistance = Math.max(3, far);
    fits(far);
    controls.update();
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

  return {fit, view(action) {
    if (action.type === 'orientation' && action.value !== mode) {
      if (action.value === 'top') previousPerspective = {target:controls.target.clone(),position:camera.position.clone()};
      mode = action.value;
      orient();
    } else if (action.type === 'north-up') {
      north = action.enabled;
      if (north) setNorth();
      else if (mode === 'perspective') resetView(camera,controls,defaultView);
    } else if (action.type === 'step') step(action);
  }};
}
