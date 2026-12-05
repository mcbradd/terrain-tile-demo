#version 300 es
precision highp float;
// TEXTURE_SAMPLES: 2
// Map layer overlay (Deviation D-26). Not a full shader: viewer/src/layer_shader.js splices the lines after the
// precision line into terrain.frag.glsl, before main(), and calls layerOverlay just before the output write.
// One texel per tile cell, row 0 north: R streams, G synthetic route, B roads, A signed trail/rail coverage.

uniform sampler2D u_layers;
uniform sampler2D u_streamFlow;
uniform vec2 u_streamClock;
uniform float u_animateStreams;
uniform vec3 u_streamColor;
uniform vec3 u_routeColor;
uniform vec3 u_roadColor;
uniform vec3 u_trailColor;
uniform vec3 u_railColor;
uniform float u_showStreams;
uniform float u_showRoute;
uniform float u_showTravel;
uniform float u_introStreams;
uniform float u_introTravel;

vec3 layerOverlay(vec3 col, vec3 tl) {
  vec3 ng = normalize(cross(dFdx(tl), dFdy(tl)));
  vec2 uv = tl.xz / u_extent;
  vec2 dx = dFdx(uv);
  vec2 dy = dFdy(uv);
  if (abs(ng.y) < 0.02) return col;   // skirts and plinth stay plain
  vec4 m = textureGrad(u_layers, uv, dx, dy);
  if (u_showTravel > 0.5) {
    float trailRail = m.a * 255.0 - 128.0;
    float trail = max(0.0, trailRail / 127.0);
    float rail = max(0.0, -trailRail / 128.0);
    col = mix(col, u_roadColor, u_introTravel * 0.9 * m.b);
    col = mix(col, u_trailColor, u_introTravel * 0.95 * trail);
    col = mix(col, u_railColor, u_introTravel * 0.95 * rail);
  }
  col = mix(col, u_routeColor, 0.55 * m.g * u_showRoute * u_introStreams);
  vec3 water = u_streamColor;
  if (u_animateStreams > 0.5 && m.r > 0.0) {
    vec2 phase = (textureGrad(u_streamFlow, uv, dx, dy).rg * 255.0 - 128.0) / 127.0;
    float crest = dot(phase, u_streamClock) / max(m.r, 0.001);
    water = mix(water, vec3(0.56, 0.86, 1.0), 0.72 * smoothstep(0.35, 0.95, crest));
  }
  return mix(col, water, 0.9 * m.r * u_showStreams * u_introStreams);
}
