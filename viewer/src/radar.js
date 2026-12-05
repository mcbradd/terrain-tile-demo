import * as THREE from 'three';

export const RADAR_PERIOD = 8000;
export const RADAR_FADE = 1100;
const TAU = Math.PI * 2;

// Back-face shells follow the actual asset geometry, including instanced PBR assets.
// Outline geometry owns its hit-time attribute; source geometry is never modified.
export function createRadar({parent, uniforms}) {
  const group = new THREE.Group();
  group.name = 'radar-outlines';
  parent.add(group);
  const shells = new Map();
  const motion = window.matchMedia('(prefers-reduced-motion: reduce)');
  let elapsed = 0, angle = 0, previous = null, active = false;
  const matrix = new THREE.Matrix4();
  const vertexShader = `
    varying float glow;
    attribute float radarHit;
    uniform float elapsed;
    uniform float width;
    void main() {
      float age = elapsed - radarHit;
      glow = pow(max(0.0, 1.0 - age / 1100.0), 2.0);
      vec4 p = modelViewMatrix * instanceMatrix * vec4(position, 1.0);
      vec3 n = normalize(normalMatrix * mat3(instanceMatrix) * normal);
      p.xyz += n * width;
      gl_Position = projectionMatrix * p;
    }`;
  const fragmentShader = `varying float glow; uniform float strength;
    void main() { gl_FragColor = vec4(0.12, 1.0, 0.62, glow * strength); }`;
  function clear() {
    for (const pair of shells.values()) for (const shell of pair) {
      group.remove(shell);
      shell.material.dispose();
      shell.geometry.dispose();
      shell.dispose();
    }
    shells.clear();
  }
  function tick(now, enabled, sources, visible = true, speed = 1, opacity = 1) {
    if (!enabled) {
      if (active) clear();
      active = false; elapsed = 0; angle = 0; previous = null;
      uniforms.u_radarEnabled.value = 0;
      group.visible = false;
      return;
    }
    active = true;
    const dt = visible && previous !== null ? Math.max(0, Math.min(now - previous, 100)) : 0;
    elapsed += dt;
    previous = visible ? now : null;
    const multiplier = Number.isFinite(speed) ? Math.max(-2, Math.min(2, speed)) : 1;
    const travel = motion.matches ? 0 : dt / RADAR_PERIOD * TAU * multiplier;
    const previousAngle = angle;
    angle = (angle + travel + TAU) % TAU;
    if (uniforms.u_radarDirection && multiplier) uniforms.u_radarDirection.value = Math.sign(multiplier);
    uniforms.u_radarAngle.value = angle;
    uniforms.u_radarEnabled.value = visible ? opacity : 0;
    group.visible = visible;
    if (!visible) return;
    const live = new Set(sources.filter(mesh => mesh.isInstancedMesh && mesh.visible && mesh.name !== 'stems'));
    for (const [source, pair] of shells) if (!live.has(source)) {
      for (const shell of pair) { group.remove(shell); shell.material.dispose(); shell.geometry.dispose(); shell.dispose(); }
      shells.delete(source);
    }
    for (const source of live) {
      if (!shells.has(source)) {
        const pair = [0.0007, 0.0017].map((width, index) => {
          const material = new THREE.ShaderMaterial({vertexShader, fragmentShader,
            uniforms:{elapsed:{value:0}, width:{value:width}, strength:{value:index ? 0.16 : 0.85}},
            side:THREE.BackSide, transparent:true, depthWrite:false, toneMapped:false});
          const geometry = source.geometry.clone();
          geometry.setAttribute('radarHit', new THREE.InstancedBufferAttribute(new Float32Array(source.instanceMatrix.count).fill(-100000), 1));
          const shell = new THREE.InstancedMesh(geometry, material, source.instanceMatrix.count);
          shell.instanceMatrix = source.instanceMatrix;
          shell.matrixAutoUpdate = false;
          shell.frustumCulled = false;
          shell.name = 'radar-' + source.name;
          group.add(shell);
          return shell;
        });
        shells.set(source, pair);
      }
      source.updateWorldMatrix(true, false);
      parent.updateWorldMatrix(true, false);
      matrix.copy(parent.matrixWorld).invert().multiply(source.matrixWorld);
      for (const shell of shells.get(source)) {
        shell.matrix.copy(matrix);
        shell.count = source.count;
        const hits = shell.geometry.getAttribute('radarHit');
        const transforms = source.instanceMatrix.array;
        for (let i = 0; i < source.count; i++) {
          const bearing = (Math.atan2(transforms[i * 16 + 12], -transforms[i * 16 + 14]) + TAU) % TAU;
          const distance = ((bearing - previousAngle) * Math.sign(travel) + TAU) % TAU;
          if (travel !== 0 && distance <= Math.abs(travel)) hits.setX(i, elapsed - dt * (1 - distance / Math.abs(travel)));
        }
        hits.needsUpdate = true;
        shell.material.uniforms.elapsed.value = elapsed;
        shell.material.userData.baseStrength ??= shell.material.uniforms.strength.value;
        shell.material.uniforms.strength.value = shell.material.userData.baseStrength * opacity;
      }
    }
  }
  return {tick, clear, group};
}
