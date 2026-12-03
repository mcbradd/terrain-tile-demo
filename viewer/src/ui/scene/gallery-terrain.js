import {fitProjectedBounds} from './layout.js';

const CELLS = 60;
const FLOOR = -0.10;
const LEVELS = [0.12, 0.25, 0.38, 0.51, 0.64, 0.77];
const WALLS = ['#655b4e', '#655b4e', '#544d44', '#655b4e'];

function hill(x, z, cx, cz, sx, sz) {
  return Math.exp(-(((x - cx) / sx) ** 2) - ((z - cz) / sz) ** 2);
}

function sample(x, z, volcano) {
  const texture = (Math.sin(x * 36 + z * 28) * Math.sin(z * 29) + Math.sin(x * 55 - z * 35)) * 0.004;
  if (volcano) {
    const radius = Math.hypot(x + 0.17, z + 0.18);
    return 0.026 + 0.78 * Math.exp(-3.9 * radius) - 0.12 * hill(x, z, -0.17, -0.18, 0.10, 0.10) +
      0.11 * hill(x, z, 0.54, -0.60, 0.71, 0.44) + texture;
  }
  const bend = x + 0.33 + 0.29 * z + 0.09 * Math.sin(z * 7);
  return 0.019 + 0.54 * Math.exp(-13 * bend ** 2 - 1.15 * (z + 0.22) ** 2) +
    0.22 * hill(x, z, -0.69, 0.28, 0.29, 0.53) + 0.25 * hill(x, z, 0.36, -0.65, 0.41, 0.54) +
    0.06 * Math.sin(z * 15 + x * 8) * Math.exp(-4 * (x + 0.3) ** 2) + texture;
}

function project({x, z, h}, azimuth, elevation) {
  const depth = Math.sin(azimuth) * x + Math.cos(azimuth) * z;
  return {x: Math.cos(azimuth) * x - Math.sin(azimuth) * z,
    y: Math.sin(elevation) * depth - Math.cos(elevation) * h, depth};
}

function polygon(ctx, points, color) {
  ctx.beginPath();
  for (const [i, point] of points.entries()) i ? ctx.lineTo(point.x, point.y) : ctx.moveTo(point.x, point.y);
  ctx.closePath();
  ctx.fillStyle = color;
  ctx.fill();
}

function terrainMaterial(points, mode) {
  const [a, b, , d] = points;
  const dx = (b.h - a.h) * CELLS / 2;
  const dz = (d.h - a.h) * CELLS / 2;
  const elevation = (a.h + b.h + d.h) / 3;
  const shade = Math.max(-48, Math.min(41, (dx * 0.49 - dz * 0.54 + 0.78) * 85 / Math.hypot(dx, dz, 1) - 47));
  const slope = Math.hypot(dx, dz);
  const base = mode === 'slope' ? [185, 175 - 45 * Math.min(1, slope), 150 - 60 * Math.min(1, slope)] :
    mode === 'surface' ? (elevation > 0.30 ? [174, 143, 110] : [149, 158, 123]) : [178, 151, 119];
  return `rgb(${base.map((value, i) => Math.round(value + shade + elevation * (25 - i * 3))).join(' ')})`;
}

function line(ctx, points) {
  ctx.beginPath();
  ctx.moveTo(points[0].x, points[0].y);
  for (const point of points.slice(1)) ctx.lineTo(point.x, point.y);
  ctx.stroke();
}

function contours(ctx, vertices, display) {
  for (const level of LEVELS) {
    const ends = [];
    for (const [index, a] of vertices.entries()) {
      const b = vertices[(index + 1) % vertices.length];
      if ((a.h < level) === (b.h < level)) continue;
      const t = (level - a.h) / (b.h - a.h);
      ends.push(display({x: a.x + (b.x - a.x) * t, z: a.z + (b.z - a.z) * t, h: level}));
    }
    for (let i = 1; i < ends.length; i += 2) line(ctx, [ends[i - 1], ends[i]]);
  }
}

// This illustration exercises viewport and state behavior without the production renderer or source tiles.
export function drawGalleryTerrain(canvas, {aoi, mode, overlays, topView, northUp}) {
  const {width, height} = canvas.getBoundingClientRect();
  if (width < 50 || height < 50) return;
  const pixelRatio = Math.min(window.devicePixelRatio || 1, 2);
  canvas.width = Math.round(width * pixelRatio);
  canvas.height = Math.round(height * pixelRatio);
  const ctx = canvas.getContext('2d');
  ctx.scale(pixelRatio, pixelRatio);
  const azimuth = northUp ? 0 : Math.PI * 0.20;
  const elevation = topView ? Math.PI / 2 : Math.PI * 0.21;
  const view = p => project(p, azimuth, elevation);
  const volcano = aoi === 'st_helens_01';
  const worldPoint = (x, z) => ({x, z, h: sample(x, z, volcano)});
  const grid = Array.from({length: CELLS + 1}, (_, row) => Array.from({length: CELLS + 1}, (_, column) =>
    worldPoint(-1 + 2 * column / CELLS, -1 + 2 * row / CELLS)));
  const far = grid[0];
  const near = grid[CELLS];
  const left = grid.map(row => row[0]);
  const right = grid.map(row => row[CELLS]);
  const border = [left, far, near, right];
  const bottom = points => points.map(point => ({...point, h: FLOOR}));
  const fit = fitProjectedBounds([...grid.flat(), ...bottom(border.flat())].map(view), width, height);
  if (!fit) return;
  const display = point => {
    const projected = view(point);
    return {x: fit.x + fit.scale * projected.x, y: fit.y + fit.scale * projected.y};
  };

  if (!topView) {
    polygon(ctx, [far[0], far.at(-1), near.at(-1), near[0]].map(p => ({...p, h: FLOOR})).map(display), '#544d44');
    for (const [index, edge] of border.entries()) {
      polygon(ctx, [...edge, ...bottom(edge).reverse()].map(display), WALLS[index]);
    }
  }

  const faces = [];
  for (let row = 0; row < CELLS; row++) {
    for (let col = 0; col < CELLS; col++) {
      const vertices = [grid[row][col], grid[row][col + 1], grid[row + 1][col + 1], grid[row + 1][col]];
      faces.push({vertices, depth: vertices.reduce((sum, point) => sum + view(point).depth, 0)});
    }
  }
  for (const {vertices} of faces.sort((a, b) => a.depth - b.depth)) {
    const color = terrainMaterial(vertices, mode);
    polygon(ctx, vertices.map(display), color);
    // Cover raster seams without adding contrast along triangle edges.
    ctx.lineWidth = .55;
    ctx.strokeStyle = color;
    ctx.stroke();
    if (overlays.contours) {
      ctx.strokeStyle = '#51443872';
      contours(ctx, vertices, display);
    }
  }
  if (overlays.grid) {
    ctx.strokeStyle = '#453b3155';
    for (const index of [11, 22, 33]) {
      line(ctx, grid[index].map(display));
      line(ctx, grid.map(row => display(row[index])));
    }
  }
  if (overlays.streams) {
    ctx.strokeStyle = '#376c95';
    ctx.lineWidth = 1.6;
    line(ctx, Array.from({length: 50}, (_, i) => display(worldPoint(i / 27 - 0.82, .58 + .15 * Math.sin(i / 7)))));
  }
  if (overlays.scatter) {
    ctx.fillStyle = '#4d6346';
    for (let i = 0; i < 16; i++) {
      const point = display(worldPoint(.38 + .17 * Math.sin(i * 2.3), .12 + i * .045));
      ctx.fillRect(point.x, point.y, 2, 2);
    }
  }
  if (overlays.entities) {
    const feature = display(worldPoint(.42, .25));
    ctx.fillStyle = '#252b26';
    ctx.strokeStyle = '#f3e7cb';
    ctx.lineWidth = 1.4;
    ctx.fillRect(feature.x - 3, feature.y - 3, 6, 6);
    ctx.strokeRect(feature.x - 3, feature.y - 3, 6, 6);
  }
}
