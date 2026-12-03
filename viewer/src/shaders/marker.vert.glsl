#version 300 es
precision highp float;

// Track marker (Deviation D-26): one point primitive at u_pos, in table meters. No triangles.
uniform mat4 projectionMatrix;
uniform mat4 modelViewMatrix;
uniform vec3 u_pos;
uniform float u_sizePx;

in vec3 position;

void main() {
  gl_Position = projectionMatrix * modelViewMatrix * vec4(u_pos + position, 1.0);
  gl_PointSize = u_sizePx;
}
