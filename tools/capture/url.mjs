// The one place capture.mjs builds a viewer URL. Every page it opens carries the AOI it was asked for, so the
// screenshots and bench.json come from the same area that `--aoi` names.
export function withAoi(base, query, aoi) {
  const q = new URLSearchParams(query.replace(/^\?/, ''));
  q.set('aoi', aoi);
  return `${base}?${q}`;
}
