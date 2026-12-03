export const SPATIAL_READING = Object.freeze({
  characterDegrees:0.7, controlDegrees:2, minDepth:1.25, maxDepth:2, defaultDepth:1.5,
  maxUnselectedLabels:6, near:0.05, far:20,
});

export function angularSizeMetres(distance, degrees) {
  if (!Number.isFinite(distance) || distance <= 0 || !Number.isFinite(degrees) || degrees <= 0 || degrees >= 180) {
    throw new RangeError('Expected a positive reading distance and an angle below 180 degrees');
  }
  return 2 * distance * Math.tan(degrees * Math.PI / 360);
}

export function xrSlateLayout(actions, depth = SPATIAL_READING.defaultDepth) {
  if (depth < SPATIAL_READING.minDepth || depth > SPATIAL_READING.maxDepth || !Number.isFinite(depth)) {
    throw new RangeError('Slate depth outside the design range');
  }
  const control = angularSizeMetres(depth, SPATIAL_READING.controlDegrees);
  const character = angularSizeMetres(depth, SPATIAL_READING.characterDegrees);
  const gap = control * 0.13;
  const column = control * 4.15;
  const width = 2 * column + 3 * gap;
  const header = control * 1.64;
  const height = Math.ceil(actions.length / 2) * (control + gap) + header + gap;
  const targets = actions.map(({id, disabled}, index) => ({
    id, disabled:!!disabled, left:gap + (index % 2) * (column + gap), top:header + Math.floor(index / 2) * (control + gap),
    width:column, height:control,
  }));
  return {width, height, character, control, targets, gap, header};
}

export function hitSpatialTarget(layout, x, y) {
  return layout.targets.find(rect => !rect.disabled && x >= rect.left && x < rect.left + rect.width &&
    y >= rect.top && y < rect.top + rect.height)?.id ?? null;
}

function overlaps(left, right) {
  return left.x < right.x + right.width && left.x + left.width > right.x &&
    left.y < right.y + right.height && left.y + left.height > right.y;
}

function inView(rect, view) {
  return rect.x >= view.left && rect.y >= view.top &&
    rect.x + rect.width <= view.right && rect.y + rect.height <= view.bottom;
}

// Each candidate supplies screen-space rectangles for every active eye/view. A label
// is drawn only when its full geometry can be read in all of them.
export function visibleSpatialLabels(candidates, views, maxUnselected = SPATIAL_READING.maxUnselectedLabels) {
  if (!views.length || !Number.isInteger(maxUnselected) || maxUnselected < 0) return [];
  const sorted = [...candidates].sort((a, b) => Number(!!b.selected) - Number(!!a.selected));
  const accepted = [];
  let others = 0;
  for (const label of sorted) {
    if (!label.selected && others >= Math.min(SPATIAL_READING.maxUnselectedLabels, maxUnselected)) continue;
    if (label.occluded || label.rects?.length !== views.length ||
        label.rects.some((rect, i) => !rect || !inView(rect, views[i]) ||
          accepted.some(other => overlaps(rect, other.rects[i])))) continue;
    accepted.push(label);
    if (!label.selected) others += 1;
  }
  return accepted;
}
