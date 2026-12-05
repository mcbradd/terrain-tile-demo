const BASE = 'vec3  base = ramp(t);';

export function composeImageryFrag(source) {
  if (!source.includes(BASE)) throw new Error('Terrain base color insertion point unavailable');
  return source.replace('void main() {', 'uniform sampler2D u_imagery; uniform float u_introImagery;\n\nvoid main() {')
    // North-first pixel-is-area rows, uploaded without a vertical flip. The sRGB sampler returns linear RGB.
    .replace(BASE, 'vec3 base = mix(ramp(t), texture(u_imagery, v_tl.xz / u_extent).rgb, u_introImagery);');
}
