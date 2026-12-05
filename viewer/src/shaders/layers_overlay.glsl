#version 300 es
precision highp float;
// TEXTURE_SAMPLES: 1
// Map layer overlay (Deviation D-26). Not a full shader: viewer/src/layer_shader.js splices the lines after the
// precision line into terrain.frag.glsl, before main(), and calls layerOverlay just before the output write.
// The overlay texture has one texel per tile cell, row 0 north: R is the NHD streams, G is the synthetic track route.

uniform sampler2D u_layers;
uniform vec3 u_streamColor;
uniform vec3 u_routeColor;
uniform float u_showStreams;
uniform float u_showRoute;
uniform float u_introStreams;

vec3 layerOverlay(vec3 col, vec3 tl) {
  vec3 ng = normalize(cross(dFdx(tl), dFdy(tl)));
  if (abs(ng.y) < 0.02) return col;   // skirts and plinth stay plain
  vec4 m = texture(u_layers, clamp(tl.xz / u_extent, 0.0, 1.0));
  col = mix(col, u_routeColor, 0.55 * m.g * u_showRoute * u_introStreams);
  return mix(col, u_streamColor, 0.9 * m.r * u_showStreams * u_introStreams);
}
