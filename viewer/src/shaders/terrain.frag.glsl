#version 300 es
// TEXTURE_SAMPLES: 2
precision highp float;

// Terrain fragment stage (SPEC 10.3). Standalone GLSL ES 3.00 with no engine chunks and no includes.
// Output is linear RGB. The composite pass encodes sRGB.

uniform sampler2D u_height;
uniform sampler2D u_nao;
uniform float u_hMin;
uniform float u_hMax;
uniform float u_exag;
uniform float u_extent;
uniform float u_radarAngle;
uniform float u_radarEnabled;
uniform float u_radarDirection;
uniform vec2 u_gridOffset;
uniform vec3 u_ramp[4];
uniform float u_rampT[4];
uniform vec3 u_lightDir;
uniform float u_additive;
uniform float u_kDim;
uniform float u_aoFloor;
uniform float u_shadeBase;
uniform float u_shadeGain;
uniform float u_shadeMax;
uniform vec3 u_lineColor;
uniform vec3 u_plinthColor;
uniform float u_alphaMinor;
uniform float u_alphaIndex;
uniform float u_alphaGrid;
uniform float u_interval;
uniform float u_indexEvery;
uniform float u_wMinor;
uniform float u_wIndex;
uniform float u_wGrid;
uniform float u_chunkLod[16];
uniform float u_debugLod;
uniform float u_slopeClasses;   // P1.5: 0.0 off, 1.0 slope-class overlay on (illustrative, D-21)

in vec3 v_tl;

out vec4 fragColor;

// Piecewise linear over the 4 stops, in linear RGB.
vec3 ramp(float t) {
  vec3 c = u_ramp[0];
  for (int i = 0; i < 3; i++) {
    float a = u_rampT[i];
    float b = u_rampT[i + 1];
    if (t >= a) {
      c = mix(u_ramp[i], u_ramp[i + 1], clamp((t - a) / max(b - a, 1e-6), 0.0, 1.0));
    }
  }
  return c;
}

// LOD debug tint (SPEC 13.5), sRGB hex converted to linear RGB.
vec3 lodTint(float k) {
  int i = int(clamp(k + 0.5, 0.0, 4.0));
  if (i == 0) return vec3(0.0273, 0.2051, 0.0319);   // #2E7D32
  if (i == 1) return vec3(0.3419, 0.3372, 0.0176);   // #9E9D24
  if (i == 2) return vec3(0.9473, 0.3916, 0.0185);   // #F9A825
  if (i == 3) return vec3(0.8632, 0.1500, 0.0000);   // #EF6C00
  return vec3(0.5647, 0.0212, 0.0212);               // #C62828
}

// Slope-class overlay tint (P1.5, illustrative): below 15, 15 to 30, above 30 degrees. sRGB hex as linear RGB.
vec3 slopeTint(float deg) {
  if (deg < 15.0) return vec3(0.1590, 0.3663, 0.1590);   // #6FA36F
  if (deg < 30.0) return vec3(0.7454, 0.4793, 0.0685);   // #E0B84A
  return vec3(0.6308, 0.0976, 0.0497);                   // #D0583F
}

// Measure how much of the projected pixel footprint overlaps the contour stroke.
float contourCoverage(float distancePx, float halfWidth, float footprint) {
  float halfPixel = 0.5 * footprint;
  float overlap = min(halfWidth, distancePx + halfPixel) - max(-halfWidth, distancePx - halfPixel);
  return clamp(overlap / footprint, 0.0, 1.0);
}

void main() {
  vec2  uv   = clamp(v_tl.xz / u_extent, 0.5 / 1024.0, 1.0 - 0.5 / 1024.0);
  vec2  hs   = textureLod(u_height, uv, 0.0).rg;   // level 0 always: contours must not move with view angle
  float h    = u_hMin + (hs.r * 65280.0 + hs.g * 255.0) / 65535.0 * (u_hMax - u_hMin);
  vec4  nao  = texture(u_nao, uv);
  vec2  nxz  = nao.rg * 2.0 - 1.0;
  float ny   = sqrt(max(1.0 - dot(nxz, nxz), 0.0));
  vec3  n    = normalize(vec3(nxz.x * u_exag, ny, nxz.y * u_exag));
  float t    = clamp((h - u_hMin) / (u_hMax - u_hMin), 0.0, 1.0);
  vec3  base = ramp(t);
  float shadeRel = max(dot(n, u_lightDir), 0.0) / 0.70710678;   // flat ground = 1
  vec3  lit  = base * u_kDim * mix(u_aoFloor, 1.0, nao.b)
             * clamp(u_shadeBase + u_shadeGain * shadeRel, 0.0, u_shadeMax);

  // slope classes (P1.5): true-scale slope of the normal, which bake takes from the height grid's central
  // differences, as the cursor readout does. Lit like the ramp so relief still reads; lines stay on top.
  float slopeDeg = degrees(atan(length(nxz), ny));
  vec3  tintLit  = slopeTint(slopeDeg) * u_kDim * clamp(u_shadeBase + u_shadeGain * shadeRel, 0.0, u_shadeMax);
  lit = mix(lit, tintLit, 0.6 * u_slopeClasses);

  // lines: distance in pixels to the nearest line, antialiased, faded when dense
  float c    = h / u_interval;
  vec2 contourGradient = vec2(dFdx(c), dFdy(c));
  float fwC  = abs(contourGradient.x) + abs(contourGradient.y);
  float grad = max(length(contourGradient), 1e-6);
  float footprint = max(fwC / grad, 1e-6);
  float dMin = abs(fract(c - 0.5) - 0.5) / grad;
  float lMin = contourCoverage(dMin, u_wMinor, footprint) * (1.0 - smoothstep(0.25, 0.5, fwC));
  float ci   = c / u_indexEvery;
  float fwI  = fwC / u_indexEvery;
  float dIdx = abs(fract(ci - 0.5) - 0.5) * u_indexEvery / grad;
  float lIdx = contourCoverage(dIdx, u_wIndex, footprint) * (1.0 - smoothstep(0.25, 0.5, fwI));
  lMin *= (1.0 - lIdx);                      // index line replaces the minor under it
  vec2  g    = (vec2(v_tl.x, -v_tl.z) + u_gridOffset) / 1000.0;
  vec2  fwG  = fwidth(g);
  vec2  dG2  = abs(fract(g - 0.5) - 0.5) / max(fwG, vec2(1e-6));
  float lGrd = (1.0 - smoothstep(u_wGrid - 0.5, u_wGrid + 0.5, min(dG2.x, dG2.y)))
             * (1.0 - smoothstep(0.25, 0.5, max(fwG.x, fwG.y)));

  vec3 col;
  if (u_additive < 0.5) {                    // opaque: lines replace the surface
    col = mix(lit, u_lineColor, u_alphaMinor * lMin);
    col = mix(col, u_lineColor, u_alphaIndex * lIdx);
    col = mix(col, u_lineColor, u_alphaGrid  * lGrd);
  } else {                                   // additive: lines add light
    col = lit + u_lineColor * (u_alphaMinor * lMin + u_alphaIndex * lIdx + u_alphaGrid * lGrd);
  }

  // skirts and plinth: a heightfield surface is never vertical, a skirt always is
  vec3 ng = normalize(cross(dFdx(v_tl), dFdy(v_tl)));
  if (abs(ng.y) < 0.02) col = u_plinthColor;

  // LOD debug view: tint each chunk by its selected LOD
  float chunk = min(floor(v_tl.x / 2560.0), 3.0) + 4.0 * min(floor(v_tl.z / 2560.0), 3.0);
  col = mix(col, lodTint(u_chunkLod[int(max(chunk, 0.0))]), u_debugLod);

  if (u_radarEnabled > 0.0 && abs(ng.y) >= 0.02) {
    vec2 delta = v_tl.xz - vec2(u_extent * 0.5);
    float bearing = atan(delta.x, -delta.y);
    float age = mod((u_radarAngle - bearing) * u_radarDirection, 6.28318530718);
    float edge = 1.0 - smoothstep(0.008, 0.022, age);
    float trail = exp(-age * 18.0) * (1.0 - smoothstep(0.20, 0.35, age));
    col = mix(col, vec3(0.12, 1.0, 0.62), max(edge * 0.88, trail * 0.42) * u_radarEnabled);
  }
  fragColor = vec4(clamp(col, 0.0, 1.0), 1.0);   // linear; the composite pass encodes sRGB
}
