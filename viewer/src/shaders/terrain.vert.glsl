#version 300 es
precision highp float;

// Terrain vertex stage (SPEC 10.2). Input positions are tile-local (TL) meters.

uniform mat4 projectionMatrix;
uniform mat4 modelViewMatrix;

in vec3 position;

out vec3 v_tl;

void main() {
  v_tl = position;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
