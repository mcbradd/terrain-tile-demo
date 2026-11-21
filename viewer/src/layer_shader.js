// Splices shaders/layers_overlay.glsl into terrain.frag.glsl (Deviation D-26). No dependencies, so
// tests/glsl_compile.mjs compiles exactly the source the viewer uses. terrain.frag.glsl itself is unchanged.
export const MAIN = '\nvoid main() {';
export const OUTPUT = '  fragColor = vec4(clamp(col, 0.0, 1.0), 1.0);';

export function composeLayerFrag(terrainFrag, overlay) {
  if (!terrainFrag.includes(MAIN) || !terrainFrag.includes(OUTPUT)) {
    throw new Error('terrain.frag.glsl no longer has the main() and output lines the layer overlay splices at');
  }
  const body = overlay.split(/\r?\n/).slice(2).join('\n'); // drop the #version and precision lines
  return terrainFrag.replace(MAIN, `\n${body}${MAIN}`).replace(OUTPUT, `  col = layerOverlay(col, v_tl);\n${OUTPUT}`);
}
