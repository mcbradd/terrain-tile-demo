/** Select a layout from the usable CSS viewport and actual session or input capabilities. */
export function sceneLayout({width, height, actualSessionBlend = null, inputCapabilities = {}, densityPreference = 'auto'}) {
  const coarse = inputCapabilities.coarsePointer || inputCapabilities.touch;
  const density = coarse || densityPreference === 'comfortable' ? 'comfortable' : 'compact';
  if (['opaque', 'alpha-blend', 'additive'].includes(actualSessionBlend)) {
    return {layoutClass: 'spatial', density, shortHeight: false, detail: 'spatial'};
  }
  const layoutClass = width < 720 ? 'phone' : width >= 1200 && height >= 720 ? 'wide' : 'medium';
  const shortHeight = height <= 480;
  return {layoutClass, density, shortHeight,
    detail: shortHeight ? 'focused' : layoutClass === 'wide' ? 'dock' : 'sheet'};
}

/** Fit projected bounds into the scene element, leaving a real pixel margin on both axes. */
export function fitProjectedBounds(points, width, height, margin = 24) {
  if (points.length === 0 || width <= margin * 2 || height <= margin * 2) return null;
  const bounds = {left: Infinity, right: -Infinity, top: Infinity, bottom: -Infinity};
  for (const {x, y} of points) {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    bounds.left = Math.min(bounds.left, x);
    bounds.right = Math.max(bounds.right, x);
    bounds.top = Math.min(bounds.top, y);
    bounds.bottom = Math.max(bounds.bottom, y);
  }
  const spanX = bounds.right - bounds.left;
  const spanY = bounds.bottom - bounds.top;
  if (spanX <= 0 || spanY <= 0) return null;
  const scale = Math.min((width - margin * 2) / spanX, (height - margin * 2) / spanY);
  return {scale, x: (width - (bounds.left + bounds.right) * scale) / 2,
    y: (height - (bounds.top + bounds.bottom) * scale) / 2};
}
