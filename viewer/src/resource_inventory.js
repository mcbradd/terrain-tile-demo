// GPU allocation estimates from Three's live handles, separate from transfers.
import * as THREE from 'three';

const FORMATS = new Map([
  [THREE.RedFormat, new Map([[THREE.UnsignedByteType,'r8'],[THREE.UnsignedShortType,'r16'],[THREE.FloatType,'r32f']])],
  [THREE.RedIntegerFormat, new Map([[THREE.UnsignedByteType,'r8'],[THREE.UnsignedShortType,'r16']])],
  [THREE.RGFormat, new Map([[THREE.UnsignedByteType,'rg8'],[THREE.UnsignedShortType,'rg16'],
    [THREE.HalfFloatType,'rg16f'],[THREE.FloatType,'rg32f']])],
  [THREE.RGIntegerFormat, new Map([[THREE.UnsignedByteType,'rg8'],[THREE.UnsignedShortType,'rg16']])],
  [THREE.RGBAFormat, new Map([[THREE.UnsignedByteType,'rgba8'],[THREE.HalfFloatType,'rgba16f'],[THREE.FloatType,'rgba32f']])],
  [THREE.RGBAIntegerFormat, new Map([[THREE.UnsignedByteType,'rgba8']])],
  [THREE.DepthFormat, new Map([[THREE.UnsignedShortType,'depth16'],[THREE.UnsignedIntType,'depth24stencil8'],[THREE.FloatType,'r32f']])],
  [THREE.DepthStencilFormat, new Map([[THREE.UnsignedInt248Type,'depth24stencil8']])],
]);
const INTERNAL = new Map([
  ['R8','r8'],['R8UI','r8'],['RG8','rg8'],['RG8UI','rg8'],['RGBA8','rgba8'],['RGBA8UI','rgba8'],
  ['SRGB8_ALPHA8','srgb8_alpha8'],['R16','r16'],['R16UI','r16'],['RG16','rg16'],['RG16UI','rg16'],
  ['RG16F','rg16f'],['RGBA16F','rgba16f'],['R32F','r32f'],['RG32F','rg32f'],['RGBA32F','rgba32f'],
  ['DEPTH_COMPONENT16','depth16'],['DEPTH_COMPONENT24','depth24stencil8'],['DEPTH_COMPONENT32F','r32f'],
  ['DEPTH24_STENCIL8','depth24stencil8'],
]);
const PASS_GROUPS = [
  ['scene','scene-other','overhead'],['terrainGroup','terrain','terrain'],
  ['entityGroup','entities','entities'],['scatterGroup','scatter','entities'],
  ['layersGroup','operational-overlays','terrain'],['disc','ground-disc','overhead'],
  ['selectionMarker','selection-markers','overhead'],['replayMarker','replay-markers','overhead'],
  ['wireGroup','debug-wireframe','overhead'],['xrGroup','xr-spatial-ui','overhead'],
  ['compositeScene','composite','overhead'],['heatScene','debug-heatmap','overhead'],
];
const priority = {overhead:0,terrain:1,entities:1};
const preferContent = (old,next) => priority[next] > priority[old] ? next : old;
const positive = value => Number.isSafeInteger(value) && value > 0;
const mipCount = (width,height) => 1 + Math.floor(Math.log2(Math.max(width,height)));

function dimensions(width,height) {
  if (!positive(width) || !positive(height)) throw new Error('Unavailable texture dimensions');
  return {width,height};
}

function formatOf(texture, forceLinear=false) {
  if (!texture.internalFormat && !texture.isVideoTexture && !forceLinear &&
      texture.format === THREE.RGBAFormat && texture.type === THREE.UnsignedByteType &&
      texture.colorSpace === THREE.SRGBColorSpace) return 'srgb8_alpha8';
  const format = texture.internalFormat
    ? INTERNAL.get(texture.internalFormat) : FORMATS.get(texture.format)?.get(texture.type);
  if (!format || texture.isCompressedTexture) throw new Error('Unsupported resident texture format');
  return format;
}

export function describeTexture(texture,{id,scope='overhead',width,height,layers,samples=1,forceLinear=false}={}) {
  const base = texture.mipmaps?.[0] ?? texture.image;
  const image = Array.isArray(base) ? base[0]?.image ?? base[0] : base;
  const size = dimensions(width ?? image?.width,height ?? image?.height);
  const levels = texture.mipmaps?.length || (texture.generateMipmaps ? mipCount(size.width,size.height) : 1);
  const layerCount = layers ?? (texture.isCubeTexture ? 6 : image?.depth ?? 1);
  const format = formatOf(texture,forceLinear);
  if (!positive(layerCount) || !positive(samples) || levels > mipCount(size.width,size.height))
    throw new Error('Unsupported texture layers, samples or mip count');
  if (texture.isData3DTexture && levels > 1) {
    return Array.from({length:levels},(_,level) => ({
      id:id + '-mip-' + level,scope,format,samples,levels:1,
      width:Math.max(1,Math.floor(size.width / 2 ** level)),
      height:Math.max(1,Math.floor(size.height / 2 ** level)),
      layers:Math.max(1,Math.floor(layerCount / 2 ** level)),
    }));
  }
  return [{id,scope,format,samples,levels,layers:layerCount,...size}];
}

function attachment({id,scope='overhead',format,samples=1,width,height,layers=1}) {
  return {id,scope,format,samples,levels:1,layers,...dimensions(width,height)};
}

// Count the resolved textures and internal attachments as distinct allocations.
// Implicit render-to-texture multisampling reserves the same conservative storage.
export function describeTarget(target,{id,maxSamples,textureId}) {
  const size = dimensions(target.width,target.height);
  const layers = target.isWebGLCubeRenderTarget ? 6 : target.depth ?? 1;
  const attachments = target.textures ?? [target.texture];
  const samples = Math.min(target.samples ?? 0,maxSamples ?? target.samples ?? 0);
  const forceLinear = target.isXRRenderTarget === true;
  if (!Array.isArray(attachments) || !attachments.length || !Number.isSafeInteger(samples) || samples < 0)
    throw new Error('Unsupported render-target attachments');
  const allocation = [];
  for (const [i,texture] of attachments.entries()) {
    allocation.push(...describeTexture(texture,{id:textureId(texture),...size,layers,forceLinear}));
    if (samples > 0) allocation.push(attachment({
      id:id + '-msaa-color-' + i,format:formatOf(texture,forceLinear),samples,...size,layers,
    }));
  }
  if (target.depthBuffer) {
    const depth = target.depthTexture;
    const format = depth ? formatOf(depth) : 'depth24stencil8';
    if (depth) allocation.push(...describeTexture(depth,{id:textureId(depth),...size,layers}));
    else allocation.push(attachment({id:id + '-depth',format,...size,layers}));
    if (samples > 0) allocation.push(attachment({id:id + '-msaa-depth',format,samples,...size,layers}));
  }
  return allocation;
}

function drawObjects(handles) {
  const result = new Map();
  for (const [key,id,scope] of PASS_GROUPS)
    handles[key]?.traverse(object => {
      if (object.geometry && object.material) result.set(object,{id,scope});
    });
  return result;
}

function texturesIn(values) {
  const result = new Set();
  function discover(value) {
    if (value?.isTexture) result.add(value);
    else if (Array.isArray(value)) value.forEach(discover);
  }
  for (const value of values) discover(value);
  return result;
}

function allocated(renderer, object, field) {
  return renderer.properties.has(object) ? renderer.properties.get(object)[field] : null;
}

function drawingBuffer(renderer) {
  const gl = renderer.getContext();
  if (renderer.getRenderTarget() !== null) throw new Error('Default drawing-buffer state unavailable');
  const size = dimensions(gl.drawingBufferWidth,gl.drawingBufferHeight);
  const samples = Math.max(1,gl.getParameter(gl.SAMPLES));
  const depth = gl.getParameter(gl.DEPTH_BITS);
  const stencil = gl.getParameter(gl.STENCIL_BITS);
  const output = [attachment({id:'default-color',format:'rgba8',samples,...size})];
  if (depth || stencil) output.push(attachment({
    id:'default-depth-stencil',format:depth === 16 && !stencil ? 'depth16' : 'depth24stencil8',samples,...size,
  }));
  return output;
}

const ENGINE_TEXTURES = [
  ['three-empty-2d',1],['three-empty-cube',6],['three-empty-array',1],['three-empty-3d',1],
].map(([id,layers]) => attachment({id,format:'rgba8',width:1,height:1,layers}));

export function createResourceInventory() {
  let nextId = 1;
  const ids = new WeakMap();
  const textures = new Map();
  const targets = new Map();
  const hooks = new Map();
  let frame = null;
  let defaults = null;

  function identity(handle,prefix) {
    if (!ids.has(handle)) ids.set(handle,prefix + '-' + nextId++);
    return ids.get(handle);
  }

  function track(collection, object, scope) {
    if (collection.has(object)) {
      const tracked = collection.get(object);
      tracked.scope = preferContent(tracked.scope,scope);
      return;
    }
    const onDispose = () => {
      collection.delete(object);
      object.removeEventListener('dispose',onDispose);
    };
    object.addEventListener('dispose',onDispose);
    collection.set(object,{scope,onDispose});
  }

  function discover(handles,current) {
    for (const [object,{scope}] of current) {
      for (const material of [].concat(object.material)) {
        const uniforms = Object.values(material.uniforms ?? {}).map(uniform => uniform.value);
        for (const texture of texturesIn([...Object.values(material),...uniforms])) track(textures,texture,scope);
        const compiled = allocated(handles.renderer,material,'uniforms');
        for (const texture of texturesIn(Object.values(compiled ?? {}).map(uniform => uniform.value)))
          track(textures,texture,'overhead');
      }
    }
    for (const texture of handles.detailTextures ?? []) track(textures,texture,'terrain');
    for (const texture of handles.backdrops ?? []) track(textures,texture,'overhead');
    for (const target of [handles.sceneTarget,handles.overdrawTarget,...(handles.extraTargets ?? [])])
      if (target) track(targets,target,'overhead');
  }

  function snapshot(handles,current=drawObjects(handles)) {
    discover(handles,current);
    const renderer = handles.renderer;
    const errors = [];
    const allocations = new Map();
    const activeTextureHandles = new Set();
    const activeTargets = new Set();
    const targetTextures = new Set();
    const textureId = texture => {
      const handle = allocated(renderer,texture,'__webglTexture');
      if (!handle) throw new Error('Target attachment has no resident texture handle');
      targetTextures.add(texture);
      activeTextureHandles.add(handle);
      return identity(handle,'texture');
    };
    const add = entry => {
      const previous = allocations.get(entry.id);
      if (previous && ['width','height','format','levels','layers','samples'].some(key => previous[key] !== entry[key])) {
        errors.push('inconsistent-allocation:' + entry.id);
      } else allocations.set(entry.id,previous ? {...entry,scope:preferContent(previous.scope,entry.scope)} : entry);
    };
    for (const target of targets.keys()) {
      if (!allocated(renderer,target,'__webglFramebuffer')) continue;
      activeTargets.add(target);
      try {
        describeTarget(target,{id:identity(target,'target'),maxSamples:renderer.capabilities.maxSamples,textureId}).forEach(add);
      } catch (error) {errors.push(error.message);}
    }
    for (const [texture,{scope}] of textures) {
      const handle = allocated(renderer,texture,'__webglTexture');
      if (!handle || targetTextures.has(texture)) continue;
      activeTextureHandles.add(handle);
      try {
        describeTexture(texture,{id:identity(handle,'texture'),scope}).forEach(add);
      } catch (error) {errors.push(error.message);}
    }
    if (handles.xrLayer) {
      errors.push('external-xr-framebuffer-allocation-unavailable');
    } else {
      const gl = renderer.getContext();
      const size = gl.drawingBufferWidth + 'x' + gl.drawingBufferHeight;
      try {
        if (!defaults || defaults.key !== size) defaults = {key:size,entries:drawingBuffer(renderer)};
        defaults.entries.forEach(add);
      } catch (error) {errors.push(error.message);}
    }
    ENGINE_TEXTURES.forEach(add);
    const memory = renderer.info.memory;
    if (memory.textures !== activeTextureHandles.size) errors.push('unreconciled-texture-handles');
    const pending = handles.pending;
    return {
      status:errors.length ? 'unavailable' : 'current',errors,
      textures:[...allocations.values()].sort((a,b) => a.id.localeCompare(b.id)),
      counts:{geometries:memory.geometries,textures:memory.textures,renderTargets:activeTargets.size},
      reconciledTextureHandles:activeTextureHandles.size,
      pendingCpu:pending ? {geometries:pending.geometries?.length ?? 0,textures:pending.textures?.length ?? 0} : null,
      allocationKind:'format_dimensions_mips_estimate',
      hiddenDriverAllocations:'unobservable',
    };
  }

  function refreshHooks(current) {
    for (const [object,hook] of hooks) {
      if (current.has(object)) continue;
      if (object.onBeforeRender === hook.before) object.onBeforeRender = hook.baseBefore;
      if (object.onAfterRender === hook.after) object.onAfterRender = hook.baseAfter;
      hooks.delete(object);
    }
    for (const object of current.keys()) {
      const existing = hooks.get(object);
      if (existing && existing.before === object.onBeforeRender && existing.after === object.onAfterRender) continue;
      const hook = {
        baseBefore:existing && object.onBeforeRender === existing.before ? existing.baseBefore : object.onBeforeRender,
        baseAfter:existing && object.onAfterRender === existing.after ? existing.baseAfter : object.onAfterRender,
      };
      hook.before = function(renderer,...args) {
        hook.baseBefore?.call(this,renderer,...args);
        if (frame) hook.last = [renderer.info.render.calls,renderer.info.render.triangles,frame];
      };
      hook.after = function(renderer,...args) {
        if (frame && hook.last?.[2] === frame) {
          const pass = frame.passes.get(frame.current.get(object).id);
          pass.draws += renderer.info.render.calls - hook.last[0];
          pass.triangles += renderer.info.render.triangles - hook.last[1];
          hook.last = null;
        }
        hook.baseAfter?.call(this,renderer,...args);
      };
      object.onBeforeRender = hook.before;
      object.onAfterRender = hook.after;
      hooks.set(object,hook);
    }
  }

  function beginFrame(handles) {
    if (frame) throw new Error('Previous resource frame never finished');
    const current = drawObjects(handles);
    refreshHooks(current);
    frame = {current,passes:new Map(PASS_GROUPS.filter(([key]) => handles[key])
      .map(([,id,scope]) => [id,{id,scope,draws:0,triangles:0}]))};
  }

  function endFrame(handles,{encodedProfileBytes,terrainSamples}={}) {
    if (!frame) throw new Error('No active resource frame');
    const measured = frame;
    frame = null;
    const {renderer} = handles;
    const record = snapshot(handles,measured.current);
    const passes = [...measured.passes.values()];
    if (passes.reduce((count,p) => count + p.draws,0) !== renderer.info.render.calls ||
        passes.reduce((count,p) => count + p.triangles,0) !== renderer.info.render.triangles)
      record.errors.push('unreconciled-render-passes');
    return {
      ...record,status:record.errors.length ? 'unavailable' : 'current',
      passes,terrainSamples,encodedProfileBytes,
      inventory:{passes:passes.map(({id,scope}) => ({id,scope})),textureIds:record.textures.map(({id}) => id)},
    };
  }

  function dispose() {
    refreshHooks(new Map());
    for (const collection of [textures,targets]) {
      for (const [object,{onDispose}] of collection) object.removeEventListener('dispose',onDispose);
      collection.clear();
    }
    frame = null;
    defaults = null;
  }

  return {beginFrame,endFrame,snapshot,dispose};
}
