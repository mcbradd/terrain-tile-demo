#version 300 es
precision highp float;
// TEXTURE_SAMPLES: 3
// Map layer overlay (Deviation D-26). Not a full shader: viewer/src/layer_shader.js splices the lines after the
// precision line into terrain.frag.glsl, before main(), and calls layerOverlay just before the output write.
// Both masks are north-first. Streams and replay use RG at tile resolution.
// Travel uses a finer RG mask with road coverage and signed trail/rail coverage.

uniform sampler2D u_layers;
uniform sampler2D u_travelMask;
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
  if (u_showTravel > 0.5) {
    vec2 travel = textureGrad(u_travelMask, uv, dx, dy).rg;
    float trailRail = travel.g * 255.0 - 128.0;
    vec3 coverage = vec3(travel.r, max(0.0, trailRail / 127.0), max(0.0, -trailRail / 128.0));
    // Narrow the stored edge ramp during magnification. When zoomed out,
    // retain averaged mip coverage so distant dashes and curves stay stable.
    vec2 size = vec2(textureSize(u_travelMask, 0));
    float footprint = max(length(dx * size), length(dy * size));
    float halfRamp = clamp(footprint / 3.0, 0.16, 0.5);
    coverage = clamp((coverage - 0.5) / (2.0 * halfRamp) + 0.5, 0.0, 1.0);
    col = mix(col, u_roadColor, u_introTravel * 0.9 * coverage.r);
    col = mix(col, u_trailColor, u_introTravel * 0.95 * coverage.g);
    col = mix(col, u_railColor, u_introTravel * 0.95 * coverage.b);
  }
  if (u_showStreams < 0.5 && u_showRoute < 0.5) return col;
  vec2 m = textureGrad(u_layers, uv, dx, dy).rg;
  col = mix(col, u_routeColor, 0.55 * m.g * u_showRoute * u_introStreams);
  vec3 water = u_streamColor;
  if (u_animateStreams > 0.5 && m.r > 0.0) {
    vec2 phase = (textureGrad(u_streamFlow, uv, dx, dy).rg * 255.0 - 128.0) / 127.0;
    float crest = dot(phase, u_streamClock) / max(m.r, 0.001);
    water = mix(water, vec3(0.56, 0.86, 1.0), 0.72 * smoothstep(0.35, 0.95, crest));
  }
  return mix(col, water, 0.9 * m.r * u_showStreams * u_introStreams);
}
