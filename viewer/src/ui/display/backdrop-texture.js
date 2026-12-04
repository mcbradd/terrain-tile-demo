import * as THREE from 'three';
import {generateDisplayBackdrop} from './recipes.js';

export function createBackdropTexture(id) {
  const {width, height, bytes} = generateDisplayBackdrop(id);
  const pixels = new Uint8Array(bytes.length);
  for (let y = 0; y < height; y += 1) {
    const start = y * width * 4;
    pixels.set(bytes.subarray(start, start + width * 4), (height - 1 - y) * width * 4);
  }
  const texture = new THREE.DataTexture(pixels, width, height, THREE.RGBAFormat);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.minFilter = THREE.NearestFilter;
  texture.magFilter = THREE.NearestFilter;
  texture.needsUpdate = true;
  return texture;
}
