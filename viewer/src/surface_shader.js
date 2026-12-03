const BASE = 'vec3  base = ramp(t);';
const SURFACE = `uniform sampler2D u_class;
uniform vec3 u_classColor[8];
`;

export function composeSurfaceFrag(terrainFrag) {
  if (!terrainFrag.includes(BASE)) throw new Error('Terrain base color insertion point unavailable');
  return terrainFrag.replace('void main() {', SURFACE + '\nvoid main() {').replace(BASE, `
  ivec2 classSize = textureSize(u_class, 0);
  ivec2 cell = clamp(ivec2(v_tl.xz * vec2(classSize) / u_extent), ivec2(0), classSize - 1);
  int classIndex = clamp(int(texelFetch(u_class, cell, 0).r * 255.0 + 0.5), 0, 7);
  vec3 base = u_classColor[classIndex];
`);
}
