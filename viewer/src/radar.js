import * as THREE from 'three';

export const RADAR_PERIOD = 8000;
export const RADAR_FADE = 1100;
const TAU = Math.PI * 2;

export function radarGlow(angle, x, z, elapsed) {
  const bearing = (Math.atan2(x, -z) + TAU) % TAU;
  const age = ((angle - bearing + TAU) % TAU) / TAU * RADAR_PERIOD;
  return age <= elapsed && age < RADAR_FADE ? (1 - age / RADAR_FADE) ** 2 : 0;
}

// Back-face shells follow the actual asset geometry, including instanced PBR assets.
// They borrow geometry and instance buffers; clearing never disposes source resources.
export function createRadar({parent, uniforms}) {
  const group = new THREE.Group();
  group.name = 'radar-outlines';
  parent.add(group);
  const shells = new Map();
  const motion = window.matchMedia('(prefers-reduced-motion: reduce)');
  let elapsed = 0, previous = null, active = false;
  const matrix = new THREE.Matrix4();
  const vertexShader = `
    varying float glow;
    uniform float angle;
    uniform float elapsed;
    uniform float width;
    void main() {
      vec3 center = instanceMatrix[3].xyz;
      float bearing = mod(atan(center.x, -center.z) + 6.28318530718, 6.28318530718);
      float age = mod(angle - bearing + 6.28318530718, 6.28318530718) * 8000.0 / 6.28318530718;
      glow = age <= elapsed ? pow(max(0.0, 1.0 - age / 1100.0), 2.0) : 0.0;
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
      shell.dispose();
    }
    shells.clear();
  }
  function tick(now, enabled, sources, visible = true) {
    if (!enabled) {
      if (active) clear();
      active = false; elapsed = 0; previous = null;
      uniforms.u_radarEnabled.value = 0;
      group.visible = false;
      return;
    }
    active = true;
    if (visible && previous !== null) elapsed += Math.min(now - previous, 100);
    previous = visible ? now : null;
    // Reduced motion retains a stationary ray; the opt-in layer remains useful.
    const angle = motion.matches ? 0 : elapsed / RADAR_PERIOD * TAU % TAU;
    uniforms.u_radarAngle.value = angle;
    uniforms.u_radarEnabled.value = visible ? 1 : 0;
    group.visible = visible;
    if (!visible) return;
    const live = new Set(sources.filter(mesh => mesh.isInstancedMesh && mesh.visible && mesh.name !== 'stems'));
    for (const [source, pair] of shells) if (!live.has(source)) {
      for (const shell of pair) { group.remove(shell); shell.material.dispose(); shell.dispose(); }
      shells.delete(source);
    }
    for (const source of live) {
      if (!shells.has(source)) {
        const pair = [0.0007, 0.0017].map((width, index) => {
          const material = new THREE.ShaderMaterial({vertexShader, fragmentShader,
            uniforms:{angle:{value:0}, elapsed:{value:0}, width:{value:width}, strength:{value:index ? 0.16 : 0.85}},
            side:THREE.BackSide, transparent:true, depthWrite:false, toneMapped:false});
          const shell = new THREE.InstancedMesh(source.geometry, material, source.instanceMatrix.count);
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
        shell.material.uniforms.angle.value = angle;
        shell.material.uniforms.elapsed.value = elapsed;
      }
    }
  }
  return {tick, clear, group};
}
