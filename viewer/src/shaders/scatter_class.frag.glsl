#version 300 es
precision highp float;

// Surface class view (Deviation D-23): the class of biomes.toml per tile cell, Lambert-lit by the baked normal.
// Texture fetches per fragment: 2 (u_class once, u_nao once). Output is linear RGB.

uniform sampler2D u_class;       // R8, one texel per tile cell, row 0 north; value = class index / 255
uniform sampler2D u_nao;
uniform float u_extent;
uniform vec3 u_lightDir;
uniform vec3 u_classColor[8];

in vec3 v_tl;

out vec4 fragColor;

void main() {
  ivec2 cell = clamp(ivec2(floor(v_tl.xz / 10.0)), ivec2(0), ivec2(1023));
  int k = clamp(int(texelFetch(u_class, cell, 0).r * 255.0 + 0.5), 0, 7);
  vec2 uv = clamp(v_tl.xz / u_extent, 0.5 / 1024.0, 1.0 - 0.5 / 1024.0);
  vec2 nxz = texture(u_nao, uv).rg * 2.0 - 1.0;
  vec3 n = vec3(nxz.x, sqrt(max(1.0 - dot(nxz, nxz), 0.0)), nxz.y);
  float shade = clamp(dot(n, u_lightDir) / 0.70710678, 0.0, 1.2);
  vec3 col = u_classColor[k];
  fragColor = vec4(clamp(col * (0.45 + 0.55 * shade), 0.0, 1.0), 1.0);
}
