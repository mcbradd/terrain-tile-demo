import * as THREE from 'three';
import { TRAVEL_COLORS } from './travel_render.js';

const PRIORITY = {road:0,rail:1,trail:2};
const MAX_CANDIDATES = 32;
const LABEL_HEIGHT = 18;
const ANCHOR_GAP = 5;
const PADDING = 7;

function routeLength({parts}) {
  let length = 0;
  for (const line of parts) {
    for (let i = 1; i < line.length; i++) {
      length += Math.hypot(line[i][0] - line[i - 1][0],line[i][1] - line[i - 1][1]);
    }
  }
  return length;
}

function intersect(a,b,padding) {
  return a.left < b.right + padding && b.left < a.right + padding &&
    a.top < b.bottom + padding && b.top < a.bottom + padding;
}

export function placeTravelLabels(candidates,viewport,{project,measure,visible,blocked = []}) {
  const results = [];
  const names = new Set();
  const {left,top,width,height} = viewport;
  const limit = width < 600 ? 5 : 10;
  let checked = 0;
  for (const candidate of candidates) {
    const key = JSON.stringify([candidate.kind,candidate.name]);
    if (names.has(key)) continue;
    const point = project(candidate);
    if (!point || point.metresPerPixel > (candidate.kind === 'trail' ? 36 : 64)) continue;
    const labelWidth = measure(candidate.name);
    const bottom = point.y - ANCHOR_GAP;
    const box = {left:point.x - labelWidth / 2,right:point.x + labelWidth / 2,top:bottom - LABEL_HEIGHT,bottom};
    if (box.left < left + PADDING || box.right > left + width - PADDING || box.top < top + PADDING ||
        point.y > top + height - PADDING || blocked.some(other => intersect(box,other,PADDING)) ||
        results.some(other => intersect(box,other.box,PADDING))) continue;
    if (checked++ >= MAX_CANDIDATES) break;
    if (!visible(candidate)) continue;
    names.add(key);
    results.push({candidate,box,...point});
    if (results.length >= limit) break;
  }
  return results;
}

// Test line of sight against the CPU copy of the displayed overview or settled elevation texture.
export function travelAnchorVisible([x,y,z],{x:ex,y:ey,z:ez},extent,heightAt) {
  const distance = Math.hypot(ex - x,ez - z);
  const steps = Math.max(1,Math.ceil(Math.min(Math.SQRT2 * extent,distance) / 20));
  const step = Math.min(1,20 / Math.max(20,distance));
  for (let i = 1; i <= steps; i++) {
    const t = i * step;
    if (t >= 1) break;
    const px = x + (ex - x) * t, pz = z + (ez - z) * t;
    if (px < 0 || px > extent || pz < 0 || pz > extent) break;
    if (heightAt(px,pz) > y + (ey - y) * t + 2) return false;
  }
  return true;
}

export function createTravelLabels(canvas,heightAt) {
  let root;
  let features;
  let heightSource;
  let candidates = [];
  const labels = new Map();
  let measure;
  const widths = new Map();
  const clip = new THREE.Vector3();
  const view = new THREE.Vector3();
  const eye = new THREE.Vector3();
  const inverse = new THREE.Matrix4();

  const departures = new Map();
  function depart(key,label) {
    if (departures.has(key)) return;
    label.classList.add('wb-travel-leaving');
    departures.set(key,setTimeout(() => {
      label.remove();
      labels.delete(key);
      departures.delete(key);
      if (!labels.size) { root?.remove(); root = null; }
    },400));
  }
  function hide() {
    for (const timer of departures.values()) clearTimeout(timer);
    departures.clear();
    root?.remove();
    root = null;
    labels.clear();
  }

  function draw({routes,viewport,camera,terrain,heightGrid,extent,scale}) {
    if (!routes?.length || !viewport) {
      for (const [key,label] of labels) depart(key,label);
      if (!routes) {
        features = heightSource = null;
        candidates = [];
        widths.clear();
        measure = null;
      }
      return;
    }
    if (features !== routes || heightSource !== heightGrid) {
      features = routes;
      heightSource = heightGrid;
      measure ??= document.createElement('canvas').getContext('2d');
      measure.font = '600 12px system-ui';
      widths.clear();
      candidates = routes.filter(feature => feature.name && feature.labelAnchor).map(feature => {
        const [x,z] = feature.labelAnchor;
        return {...feature,anchor:[x,heightAt(x,z),z],length:routeLength(feature)};
      }).sort((a,b) => PRIORITY[a.kind] - PRIORITY[b.kind] || b.length - a.length ||
        (a.sourceId < b.sourceId ? -1 : Number(a.sourceId > b.sourceId)));
    }
    const rect = canvas.getBoundingClientRect();
    inverse.copy(terrain).invert();
    eye.setFromMatrixPosition(camera.matrixWorld).applyMatrix4(inverse);
    const blocks = [...canvas.parentElement.querySelectorAll('.wb-scale:not([hidden]),.wb-annotation-label')]
      .map(element => element.getBoundingClientRect()).filter(box => box.width > 0 && box.height > 0);
    const placed = placeTravelLabels(candidates,viewport,{
      project({anchor}) {
        view.fromArray(anchor).applyMatrix4(terrain).applyMatrix4(camera.matrixWorldInverse);
        if (view.z >= 0) return null;
        clip.copy(view).applyMatrix4(camera.projectionMatrix);
        if (Math.abs(clip.x) > 1 || Math.abs(clip.y) > 1 || Math.abs(clip.z) > 1) return null;
        return {x:rect.left + (clip.x + 1) * rect.width / 2,y:rect.top + (1 - clip.y) * rect.height / 2,
          metresPerPixel:-2 * view.z * scale / (camera.projectionMatrix.elements[5] * rect.height)};
      },
      measure(name) {
        if (!widths.has(name)) widths.set(name,Math.ceil(measure.measureText(name).width) + 12);
        return widths.get(name);
      },
      visible:({anchor}) => travelAnchorVisible(anchor,eye,extent,heightAt),
      blocked:blocks,
    });
    if (!placed.length && !root) return;
    if (!root) {
      root = document.createElement('div');
      root.className = 'wb-travel-labels';
      root.setAttribute('aria-hidden','true');
      canvas.after(root);
    }
    const remaining = new Set(labels.keys());
    for (const {candidate,x,y} of placed) {
      const key = JSON.stringify([candidate.kind,candidate.sourceId]);
      let label = labels.get(key);
      if (departures.has(key)) {
        clearTimeout(departures.get(key));
        departures.delete(key);
        label.classList.remove('wb-travel-leaving');
      }
      if (!label) {
        label = document.createElement('span');
        label.className = 'wb-travel-label';
        label.style.setProperty('--travel-ink',TRAVEL_COLORS[candidate.kind]);
        label.textContent = candidate.name;
        root.append(label);
        labels.set(key,label);
      }
      label.style.translate = `${x - rect.left}px ${y - rect.top}px`;
      remaining.delete(key);
    }
    for (const candidate of remaining) {
      depart(candidate,labels.get(candidate));
    }
  }
  return {draw,hide};
}
