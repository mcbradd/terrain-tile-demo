import {button, element, hashDisclosure, selectField, status} from '../components/controls.js';
import {portableCorrection} from './correction.js';
import {assetUrl, fetchAsset} from './files.js';
import {createTurntable} from './turntable.js';

const CHANNELS = [['material', 'PBR material'], ['base_color', 'Base color'], ['normal', 'Tangent-space normals'],
  ['roughness', 'Roughness · G'], ['metallic', 'Metallic · B'], ['occlusion', 'Occlusion · R']];

function facts(pairs) {
  return element('dl', {class: 'wb-asset-facts'}, ...pairs.flatMap(([name, value]) => [element('dt', {}, name),
    element('dd', {}, value ?? 'Unavailable')]));
}

function tabs(id, panels) {
  const entries = [...panels];
  const list = element('div', {role: 'tablist', 'aria-label': 'Asset inspection', class: 'wb-studio-tabs'});
  const controls = entries.map(([title, panel], index) => {
    const suffix = `${id}-studio-${index}`;
    const tab = button(title, () => select(index), {role: 'tab', id: `${suffix}-tab`, 'aria-controls': `${suffix}-panel`});
    panel.id = `${suffix}-panel`;
    panel.setAttribute('role', 'tabpanel');
    panel.setAttribute('aria-labelledby', tab.id);
    tab.addEventListener('keydown', event => {
      const choices = {ArrowLeft: (index + controls.length - 1) % controls.length,
        ArrowRight: (index + 1) % controls.length, Home: 0, End: controls.length - 1};
      if (!Object.hasOwn(choices, event.key)) return;
      event.preventDefault();
      select(choices[event.key]);
      controls[choices[event.key]].focus();
    });
    list.append(tab);
    return tab;
  });
  function select(index) {
    controls.forEach((control, i) => {
      control.setAttribute('aria-selected', String(i === index));
      control.tabIndex = i === index ? 0 : -1;
      entries[i][1].hidden = i !== index;
    });
  }
  select(0);
  return {
    element:element('section',{class:'wb-studio-inspection'},list,...entries.map(([,panel]) => panel)),
    show(title) {
      const index = entries.findIndex(entry => entry[0] === title);
      if (index >= 0) {select(index);controls[index].focus();}
    },
  };
}

function httpsLink(value, label) {
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.username && !url.password) return element('a', {href: url.href, rel: 'noreferrer'}, label);
  } catch { /* A missing attribution link remains unavailable. */ }
  return '';
}

export function createAssetStudio({descriptor, descriptorUrl, projectBase, row, inspectRenderer = createTurntable}) {
  const available = [...descriptor.lods].sort((a, b) => a.n - b.n);
  const dir = new URL('.', descriptorUrl);
  const dimensions = descriptor.bbox_m.max.map((n, axis) => (n - descriptor.bbox_m.min[axis]).toFixed(3));
  const canvas = element('canvas', {class: 'wb-studio-canvas', tabindex: 0, 'aria-label': 'Asset turntable. Orbit with arrow keys.'});
  const fallback = element('p', {class: 'wb-muted', hidden: true}, 'Interactive rendering is unavailable on this browser.');
  const current = element('div', {role: 'status', class: 'wb-studio-status'});
  const range = selectField('LOD', [['auto', 'Auto · studio detail'], ...available.map(lod => [String(lod.n), `LOD ${lod.n}`])],
    'auto', value => load(value));
  const channel = selectField('Diagnostic channel', CHANNELS.filter(([key]) => key === 'material' ||
    descriptor.material.maps[key === 'roughness' || key === 'metallic' ? 'metallic_roughness' : key]), 'material', value => {
    frame?.setChannel(value);
  });
  const background = selectField('Background', [['studio', 'Neutral studio'], ['tabletop', 'Dark tabletop']], 'tabletop', value => {
    frame?.setBackground(value);
  });
  const lightingStatus = element('p', {class: 'wb-muted', role: 'status', hidden: true});
  const lighting = selectField('Lighting', [['rendered', 'PBR rendered'], ['softbox', 'Softbox studio HDRI'],
    ['daylight', 'Warm daylight HDRI']], 'daylight', value => void changeLighting(value));
  lighting.element.classList.add('wb-studio-lighting');
  let lightingChange = 0;
  async function changeLighting(value) {
    if (!frame?.setLighting) return;
    const generation = ++lightingChange;
    rotateLight.disabled = value === 'rendered' || graphicsLost;
    if (value === 'rendered') setLightRotation(false);
    lightingStatus.hidden = value === 'rendered';
    lightingStatus.textContent = value === 'rendered' ? '' : 'Loading HDRI�';
    try {
      await frame.setLighting(value, new URL('assets/studio/', projectBase ?? document.baseURI));
      if (generation === lightingChange) lightingStatus.hidden = true;
    } catch {
      if (generation !== lightingChange || life.signal.aborted) return;
      lighting.select.value = 'rendered';
      rotateLight.disabled = true;
      setLightRotation(false);
      await frame.setLighting('rendered');
      if (generation === lightingChange) lightingStatus.textContent = 'HDRI unavailable. PBR rendered lighting is active.';
    }
  }
  const rotate = button('Start rotation', () => {
    if (frame) setRotation(!isRotating);
  }, {'aria-pressed': 'false'});
  const rotateLight = button('Start Light Rotation', () => setLightRotation(!isLightRotating),
    {'aria-pressed': 'false'});
  for (const control of [rotate, rotateLight]) control.classList.add('wb-studio-rotation');
  const reset = button('Reset view', () => { frame?.reset(); setRotation(false); });
  const left = button('Orbit left', () => frame?.orient(-.15));
  const right = button('Orbit right', () => frame?.orient(.15));
  const retry = button('Retry LOD', () => load(range.select.value), {hidden: true});
  const scale = element('p', {class: 'wb-muted'}, `Width × height × depth ${dimensions.join(' × ')} m · front ${descriptor.front} · up ${descriptor.up}`);
  const floor = element('p', {class: 'wb-muted'});
  const life = new AbortController();
  let pending;
  let frame;
  let mounted;
  let isRotating = false;
  let isLightRotating = false;
  let graphicsLost = false;
  let still;
  const renderControls = [range.select,background.select,lighting.select,channel.select,left,right,rotate,rotateLight,reset];

  const setRotation = value => {
    isRotating = frame?.setRotating(value) ?? false;
    rotate.textContent = isRotating ? 'Pause rotation' : 'Start rotation';
    rotate.setAttribute('aria-pressed', String(isRotating));
  };
  const setLightRotation = value => {
    isLightRotating = frame?.setLightRotating?.(value) ?? false;
    rotateLight.textContent = isLightRotating ? 'Pause Light Rotation' : 'Start Light Rotation';
    rotateLight.setAttribute('aria-pressed', String(isLightRotating));
  };
  const loadBytes = (lod, signal = life.signal) => fetchAsset(assetUrl(dir, lod.file), {
    signal, expectedDigest: lod.sha256, maxBytes: lod.bytes,
  });

  function showStill(message) {
    canvas.hidden = true;
    fallback.textContent = message;
    fallback.hidden = false;
    if (row.thumbnail && !still) {
      still = element('img',{src:row.thumbnail,class:'wb-studio-still',alt:`${row.title} still preview`});
      fallback.before(still);
    }
    for (const control of renderControls) control.disabled = true;
    retry.hidden = true;
  }

  canvas.addEventListener('webglcontextlost',event => {
    if (!frame || life.signal.aborted) return;
    event.preventDefault();
    graphicsLost = true;
    pending?.abort();
    setRotation(false);
    setLightRotation(false);
    current.replaceChildren();
    showStill('Turntable graphics interrupted. Asset details and the still preview remain available.');
  },{signal:life.signal});
  canvas.addEventListener('webglcontextrestored',() => queueMicrotask(() => {
    if (!graphicsLost || !frame || life.signal.aborted) return;
    graphicsLost = false;
    still?.remove();
    still = null;
    canvas.hidden = false;
    fallback.hidden = true;
    for (const control of renderControls) control.disabled = false;
    void changeLighting(lighting.select.value);
    void load(range.select.value);
  }),{signal:life.signal});

  async function load(choice) {
    const lod = choice === 'auto' ? available[0] : available.find(lod => String(lod.n) === choice);
    if (!frame || !lod || graphicsLost || life.signal.aborted) return;
    pending?.abort();
    pending = new AbortController();
    const {signal} = pending;
    retry.hidden = true;
    current.replaceChildren(status('loading', `Loading LOD ${lod.n}`,
      mounted ? `Showing LOD ${mounted.n} until the new mesh is ready.` : undefined));
    try {
      const bytes = await loadBytes(lod, signal);
      if (signal.aborted || !await frame.load(bytes, lod, signal) || signal.aborted) return;
      mounted = lod;
      current.replaceChildren(status('neutral', `Showing LOD ${lod.n}`, `${lod.tris} triangles`));
      const view = frame.captureView?.();
      if (view) canvas.dataset.lodView = JSON.stringify(view);
      canvas.dataset.lod = String(lod.n);
    } catch {
      if (signal.aborted) return;
      retry.hidden = false;
      current.replaceChildren(status('failure', `LOD ${lod.n} unavailable`,
        mounted ? `Showing LOD ${mounted.n}.` : 'Try the download again.'));
    }
  }

  const {provenance} = descriptor;
  const materials = element('article', {class: 'wb-card'}, element('h2', {}, 'Material channels'),
    element('p', {}, 'Diagnostic views show the embedded maps on the same surface.'), channel.element,
    facts([['Atlas', `${descriptor.material.atlas.width} × ${descriptor.material.atlas.height} px`],
      ['Base color', 'sRGB'], ['Normal and packed channels', 'Linear']]));
  const geometry = element('article', {class: 'wb-card'}, element('h2', {}, 'Geometry'), scale.cloneNode(true),
    element('dl', {class: 'wb-asset-facts'}, ...available.flatMap(lod => [element('dt', {}, `LOD ${lod.n}`),
      element('dd', {}, `${lod.tris} triangles · ${lod.bytes.toLocaleString('en-US')} encoded bytes`)])));
  const correction = portableCorrection(descriptor, loadBytes, row.lod2Limit);
  const links = element('div', {class: 'wb-tool-group'},
    descriptor.brief?.file ? element('a', {href: assetUrl(dir, descriptor.brief.file), download: 'brief.md'}, 'Download asset brief') : '',
    element('a', {href: descriptorUrl, download: 'entity.json'}, 'Download asset descriptor'),
    row.sourceUrl ? element('a',{href:row.sourceUrl,download:true},
      row.sourceKind === 'review_copy' ? 'Download Blender review copy' : 'Download source asset') : '',
    httpsLink(provenance.source?.source_url, 'Scan source'), httpsLink(provenance.source?.license_url, 'Source license'));
  const recording = row.blenderRecordingUrl ? element('a',{href:row.blenderRecordingUrl,target:'_blank',rel:'noopener'},
    'Recorded Blender validation and export (new tab)') : null;
  function updateRecordingContext(state) {
    if (!recording || !state?.renderedContext) return;
    const {aoi,contentProfile} = state.renderedContext;
    const item = state.selectedItem?.origin === 'public' ? state.selectedItem.id : '';
    const target = new URL(row.blenderRecordingUrl);
    target.searchParams.set('aoi',aoi);
    target.searchParams.set('profile',contentProfile);
    if (item) target.searchParams.set('item',item);
    if (recording.href !== target.href) recording.href = target.href;
  }
  const evidence = element('div', {class: 'wb-studio-evidence'},
    element('article', {class: 'wb-card'}, element('h2', {}, 'Attribution and downloads'),
      facts([['Usage', descriptor.usage_domain === 'inspection_only' ? 'Inspection only · processed third-party scan' : 'Scene asset · authored original'],
        ['Creator', provenance.creator], ['Processor', provenance.processor], ['License', provenance.license],
        ['Scale audit', provenance.source?.scale?.audit]]), links,
      descriptor.source_blend_sha256 ? hashDisclosure(descriptor.source_blend_sha256) : '',
      ...(row.sourceRefs ?? []).map(ref => element('div',{},
        element('p',{class:'wb-muted'},`Source reference · ${ref.file}`),
        /^[a-f0-9]{64}$/.test(ref.sha256 ?? '') ? hashDisclosure(ref.sha256) : '')),
      row.sourceKind === 'review_copy' && /^[a-f0-9]{64}$/.test(row.sourceDigest ?? '') ?
        element('div',{},element('p',{class:'wb-muted'},'Blender review copy digest'),hashDisclosure(row.sourceDigest)) : '',
      row.blenderEvidenceUrl ? element('a',{href:row.blenderEvidenceUrl},'Blender validation evidence') : '',
      recording ?? '',
      row.validationUrl ? element('a', {href: row.validationUrl}, 'Source and export validation records') : ''), correction?.element ?? '');
  const view = element('div', {class: 'wb-studio-preview'}, canvas, fallback,
    element('div', {class: 'wb-studio-controls'}, range.element, background.element, lighting.element, lightingStatus,
      element('div', {class: 'wb-tool-group'}, left, right, rotate, rotateLight, reset)), scale, floor,
    element('div', {class: 'wb-tool-group'}, current, retry));
  const inspection = tabs(descriptor.id,[['Material',materials],['Geometry',geometry],['Evidence',evidence]]);
  const studio = element('div',{class:'wb-studio'},view,inspection.element);

  return {element:studio,show:inspection.show,updateRecordingContext,pauseGraphics() {setRotation(false); setLightRotation(false);},start() {
    if (frame || life.signal.aborted) return;
    try {
      frame = inspectRenderer(canvas, descriptor);
      floor.textContent = `Floor grid ${frame.spacing} m spacing · arrow marks front`;
      frame.setBackground(background.select.value);
      void changeLighting(lighting.select.value);
      setRotation(true);
      if (!rotateLight.disabled) setLightRotation(true);
      load(range.select.value);
    } catch {
      showStill('Interactive rendering is unavailable on this browser.');
    }
  }, captureView: () => frame?.captureView(), dispose() {
    life.abort();
    pending?.abort();
    correction?.dispose();
    frame?.dispose();
    frame = null;
  }};
}
