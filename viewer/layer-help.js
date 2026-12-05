// Progressive help for the production layer list; independent of renderer state.
const layerHelp = {
  contours: ['Shows elevation lines that make the terrain shape easier to read.', 'Terrain shaders & procedural tools', 'Elevation-driven lines demonstrate a procedural terrain shader that turns height data into a readable map.'],
  grid: ['Shows a reference grid across the terrain to help judge spacing and scale.', 'Map data & digital twins', 'A spatial reference helps reviewers inspect scale and placement in the georeferenced terrain.'],
  streams: ['Shows public USGS stream lines registered to the terrain.', 'Map data & digital twins', 'Combines vector hydrography with elevation data, demonstrating alignment of separate map sources in one real-time scene.'],
  entities: ['Shows the placed assets in the scene, including the portable generator and entity tokens.', 'Entity libraries & asset pipelines', 'Brings reusable assets into terrain with consistent placement, scale and levels of detail. Inspect Assets for the associated validation evidence.'],
  scatter: ['Shows procedurally distributed vegetation and rocks.', 'Procedural tools & hardware budgets', 'Demonstrates repeatable environment dressing and instanced rendering, with content adapted to the selected hardware budget.'],
  state: ['Shows the replay marker and opens its playback controls. The track is synthetic.', 'Map integration & demo content', 'Connects time-varying position to the terrain, making spatial data understandable through an interactive replay. This is a demonstration, not a live feed.'],
  radar: ['Shows an animated sweep across the terrain. Its speed control changes direction and rate.', 'Terrain shaders & demo content', 'Demonstrates an animated terrain overlay and interactive presentation controls. The sweep is illustrative; it does not detect objects or model a sensor.'],
};

function addLayerHelp() {
  const list = document.querySelector('.wb-layer-list');
  if (!list) return false;
  for (const row of list.querySelectorAll('label.wb-check-row')) {
    const input = row.querySelector('input[type="checkbox"]');
    const copy = layerHelp[input?.value];
    if (!copy || row.dataset.helpAdded) continue;
    row.dataset.helpAdded = 'true';
    const label = row.querySelector('span:not([aria-hidden])')?.textContent || input.value;
    const wrapper = document.createElement('div');
    wrapper.className = 'wb-layer-help-row';
    row.before(wrapper);
    wrapper.append(row);
    const help = document.createElement('button');
    help.type = 'button';
    help.className = 'wb-button wb-layer-help-button';
    help.textContent = '?';
    help.setAttribute('aria-label', `About ${label}`);
    help.setAttribute('aria-expanded', 'false');
    const detail = document.createElement('div');
    detail.id = `layer-help-${input.value}`;
    detail.className = 'wb-layer-help-copy';
    detail.hidden = true;
    help.setAttribute('aria-controls', detail.id);
    for (const [title, body] of [['Toggle', copy[0]], ['Job requirement', copy[1]], ['Connection', copy[2]]]) {
      const p = document.createElement('p');
      const strong = document.createElement('strong');
      strong.textContent = `${title}: `;
      p.append(strong, body);
      detail.append(p);
    }
    const close = () => { detail.hidden = true; help.setAttribute('aria-expanded', 'false'); };
    help.addEventListener('click', () => {
      detail.hidden = !detail.hidden;
      help.setAttribute('aria-expanded', String(!detail.hidden));
    });
    wrapper.addEventListener('keydown', event => {
      if (event.key === 'Escape' && !detail.hidden) {
        event.stopPropagation();
        close();
        help.focus();
      }
    });
    wrapper.append(help, detail);
  }
  return true;
}

if (!addLayerHelp()) {
  const observer = new MutationObserver(() => { if (addLayerHelp()) observer.disconnect(); });
  observer.observe(document.getElementById('workbench') || document.body, {childList: true, subtree: true});
}
