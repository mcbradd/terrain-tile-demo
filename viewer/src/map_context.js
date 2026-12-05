const FILES = {imagery:'imagery.jpg',travel:'travel.json'};

function checkDescriptor(tile, kind, descriptor) {
  const {E0:west,N_top:north} = tile.origin;
  const extent = tile.extent_m;
  const bounds = [west,north - extent,west + extent,north];
  if (tile.map_context.schemaVersion !== 1 || descriptor.url !== FILES[kind] ||
      !Number.isSafeInteger(descriptor.bytes) || descriptor.bytes <= 0 ||
      !/^[a-f0-9]{64}$/.test(descriptor.sha256) || descriptor.epsg !== tile.crs.epsg ||
      !Array.isArray(descriptor.bounds) || descriptor.bounds.length !== 4 ||
      bounds.some((value,index) => descriptor.bounds[index] !== value)) {
    throw new Error('Map data does not match this terrain.');
  }
  if (kind === 'imagery' && (!Number.isSafeInteger(descriptor.width) || descriptor.width <= 0 ||
      descriptor.height !== descriptor.width || descriptor.resolution_m !== extent / descriptor.width)) {
    throw new Error('Photograph dimensions do not match this terrain.');
  }
}

// Each enabled layer owns its request and resident resource. Selection changes cancel pending
// work, and even a result which finishes after cancellation cannot replace the current value.
export function createMapContext(load, onChange) {
  const slots = Object.fromEntries(Object.keys(FILES).map(kind => [kind,{status:'unavailable'}]));
  let tile;
  let generation;
  let contextSignal;
  let contextKey;

  function snapshot() {
    const {imagery,travel} = tile?.map_context ?? {};
    return {aoi:tile?.tile_id,generation,
      imagery:{status:slots.imagery.status,error:slots.imagery.error,source:imagery?.source,
        width:imagery?.width,height:imagery?.height,resolution_m:imagery?.resolution_m},
      travel:{status:slots.travel.status,error:slots.travel.error,source:travel?.source,counts:travel?.counts}};
  }

  function clear(slot,status) {
    slot.request?.abort();
    slot.resource?.dispose?.();
    Object.assign(slot,{request:null,resource:null,error:undefined,status});
  }

  function cancelPending() {
    let changed = false;
    for (const slot of Object.values(slots)) {
      if (slot.status !== 'loading') continue;
      clear(slot,'off');
      changed = true;
    }
    if (changed) onChange(snapshot());
  }

  async function start(kind,slot,descriptor) {
    const request = new AbortController();
    Object.assign(slot,{request,status:'loading'});
    onChange(snapshot());
    let resource;
    try {
      checkDescriptor(tile,kind,descriptor);
      resource = await load(kind,tile,descriptor,request.signal);
      request.signal.throwIfAborted();
    } catch (error) {
      resource?.dispose?.();
      if (slot.request !== request) return;
      Object.assign(slot,{request:null,status:'error',error:error.message});
      onChange(snapshot());
      return;
    }
    Object.assign(slot,{request:null,resource,status:'ready'});
    onChange(snapshot());
  }

  return {
    snapshot,
    resource:kind => slots[kind].resource,
    get encodedBytes() {
      return Object.keys(FILES).reduce((sum,kind) => sum +
        (slots[kind].status === 'ready' ? tile.map_context[kind].bytes : 0),0);
    },
    setContext(nextTile,nextGeneration,signal) {
      const key = JSON.stringify([nextTile?.tile_id,nextTile?.map_context]);
      if (key === contextKey && generation === nextGeneration && contextSignal === signal) return;
      contextSignal?.removeEventListener('abort',cancelPending);
      const previousKey = contextKey;
      tile = nextTile;
      generation = nextGeneration;
      contextSignal = signal;
      contextKey = key;
      for (const [kind,slot] of Object.entries(slots)) {
        if (key !== previousKey || slot.status === 'loading' || slot.status === 'error') {
          clear(slot,tile?.map_context?.[kind] ? 'off' : 'unavailable');
        }
      }
      contextSignal?.addEventListener('abort',cancelPending,{once:true});
      onChange(snapshot());
    },
    update(active) {
      let changed = false;
      for (const [kind,slot] of Object.entries(slots)) {
        if (active[kind] && slot.status === 'off' && !contextSignal?.aborted) {
          void start(kind,slot,tile.map_context[kind]);
        } else if (!active[kind] && !['unavailable','off'].includes(slot.status)) {
          clear(slot,'off');
          changed = true;
        }
      }
      if (changed) onChange(snapshot());
    },
  };
}
