import * as THREE from 'three';
import { angularSizeMetres, SPATIAL_READING, visibleSpatialLabels } from './xr-slate-layout.js';

const viewport = {left:0, top:0, right:1, bottom:1};
const CORNERS = [[-0.5, 0.5], [0.5, 0.5], [-0.5, -0.5], [0.5, -0.5]];

function projectedRect(object, width, height, camera) {
  const points = CORNERS.map(([x,y]) => new THREE.Vector3(x * width, y * height, 0)
    .applyMatrix4(object.matrixWorld).project(camera));
  if (points.some(point => point.z < -1 || point.z > 1 || !Number.isFinite(point.z))) return null;
  const x = points.map(point => (point.x + 1) / 2);
  const y = points.map(point => (1 - point.y) / 2);
  return {x:Math.min(...x), y:Math.min(...y), width:Math.max(...x) - Math.min(...x),
    height:Math.max(...y) - Math.min(...y)};
}

export function createXrAnnotations({treatment, document = globalThis.document}) {
  const group = new THREE.Group();
  group.name = 'XR terrain annotations';
  const markers = new Map();
  const plane = new THREE.PlaneGeometry(1, 1);

  function release(marker) {
    marker.panel.removeFromParent();
    marker.leader.removeFromParent();
    marker.texture.dispose();
    marker.panel.material.dispose();
    marker.leader.geometry.dispose();
    marker.leader.material.dispose();
  }

  function getMarker(item) {
    const text = String(item.label ?? item.id);
    const selected = item.selected === true;
    const current = markers.get(item.id);
    if (current?.text === text && current.selected === selected) return current;
    if (current) release(current);
    const canvas = document.createElement('canvas');
    const context = canvas.getContext('2d');
    const short = [...text].slice(0, 22).join('') + ([...text].length > 22 ? '…' : '');
    const font = '600 34px system-ui, sans-serif';
    context.font = font;
    const glyphHeight = context.measureText('H').actualBoundingBoxAscent || 25;
    canvas.width = Math.ceil(context.measureText(short).width) + 28;
    canvas.height = 49;
    if (treatment.slateFill) {
      context.fillStyle = 'rgba(20, 28, 26, ' + treatment.slateFill + ')';
      context.fillRect(0, 0, canvas.width, canvas.height);
    }
    const color = selected ? '#f4f9cb' : '#d6f0ef';
    context.fillStyle = color;
    context.font = font;
    context.textBaseline = 'middle';
    context.fillText(short, 14, 25);
    const texture = new THREE.CanvasTexture(canvas);
    texture.colorSpace = THREE.SRGBColorSpace;
    const panel = new THREE.Mesh(plane, new THREE.MeshBasicMaterial({map:texture, transparent:true, depthWrite:false, toneMapped:false}));
    const leader = new THREE.Line(new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), new THREE.Vector3()]),
      new THREE.LineBasicMaterial({color, toneMapped:false}));
    group.add(panel, leader);
    const next = {text, selected, texture, panel, leader, glyphHeight, width:canvas.width, height:canvas.height};
    markers.set(item.id, next);
    return next;
  }

  function update(items, {cameras, orientation, panelObstacle, occluded}) {
    for (const marker of markers.values()) { marker.panel.visible = false; marker.leader.visible = false; }
    if (!cameras?.length || !orientation) return [];
    const eye = new THREE.Vector3();
    cameras[0].getWorldPosition(eye);
    const ids = new Set();
    const candidates = items.flatMap(item => {
      if (item.anchor?.length !== 3 || !item.anchor.every(Number.isFinite) || ids.has(item.id)) return [];
      ids.add(item.id);
      const world = new THREE.Vector3(...item.anchor);
      const position = world.clone();
      const heightMW = angularSizeMetres(Math.max(SPATIAL_READING.near, eye.distanceTo(position)), SPATIAL_READING.characterDegrees);
      position.y += 3 * heightMW;
      const marker = getMarker(item);
      const {panel, leader} = marker;
      const width = heightMW * marker.width / marker.glyphHeight;
      const height = heightMW * marker.height / marker.glyphHeight;
      panel.position.copy(group.worldToLocal(position.clone()));
      panel.quaternion.copy(orientation);
      panel.scale.set(1, 1, 1);
      panel.updateMatrixWorld(true);
      const rects = cameras.map(camera => projectedRect(panel, width, height, camera));
      panel.scale.set(width, height, 1);
      const points = leader.geometry.getAttribute('position');
      points.setXYZ(0, ...group.worldToLocal(world.clone()).toArray());
      points.setXYZ(1, ...panel.position.toArray());
      points.needsUpdate = true;
      leader.geometry.computeBoundingSphere();
      return [{id:item.id, selected:item.selected, rects, occluded:occluded?.(world, position, cameras) === true}];
    });

    for (const [id, marker] of markers) if (!ids.has(id)) { release(marker); markers.delete(id); }
    const obstacles = panelObstacle?.visible ? [panelObstacle] : [];
    const visible = visibleSpatialLabels([...obstacles, ...candidates], cameras.map(() => viewport), treatment.slateMaxLabels);
    const accepted = visible.filter(label => !obstacles.includes(label));
    for (const label of accepted) {
      const marker = markers.get(label.id);
      marker.panel.visible = true;
      marker.leader.visible = true;
    }
    return accepted.map(label => label.id);
  }

  return {group, update, dispose() {
    group.removeFromParent();
    for (const marker of markers.values()) release(marker);
    markers.clear();
    plane.dispose();
  }};
}

export function slateObstacle(slatePanel, cameras) {
  const {x:width, y:height} = slatePanel.scale;
  slatePanel.updateMatrixWorld(true);
  const rects = cameras.map(camera => {
    const originalScale = slatePanel.scale.clone();
    slatePanel.scale.set(1, 1, 1);
    slatePanel.updateMatrixWorld(true);
    const rect = projectedRect(slatePanel, width, height, camera);
    slatePanel.scale.copy(originalScale);
    slatePanel.updateMatrixWorld(true);
    if (!rect) return null;
    const left = Math.max(0, rect.x), top = Math.max(0, rect.y);
    const right = Math.min(1, rect.x + rect.width), bottom = Math.min(1, rect.y + rect.height);
    return right > left && bottom > top ? {x:left, y:top, width:right-left, height:bottom-top} : null;
  });
  return {selected:true, visible:rects.every(Boolean), rects};
}
