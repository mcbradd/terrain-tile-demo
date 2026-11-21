// Profiles that tile.json lists and a bench result does not hold. capture.mjs refuses to save a bench.json while
// this is not empty: the page it measured came from a site/ built before the profile existed, or before the viewer
// learned to read the profile list from tile.json (X7).
export function missingProfiles(result, tile) {
  const held = Object.keys(result?.profiles ?? {});
  return Object.keys(tile.profiles ?? {}).filter((name) => !held.includes(name));
}
