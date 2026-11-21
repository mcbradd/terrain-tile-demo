#version 300 es
precision highp float;

// Track marker (Deviation D-26): a filled disc with a dark rim. Output is linear RGB.
uniform vec3 u_color;

out vec4 fragColor;

void main() {
  float r = length(gl_PointCoord - 0.5) * 2.0;
  if (r > 1.0) discard;
  fragColor = vec4(r > 0.72 ? vec3(0.01) : u_color, 1.0);
}
