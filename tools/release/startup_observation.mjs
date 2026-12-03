import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {REFERENCE_LAYOUT,qualifyReference} from '../capture/performance/reference_environment.mjs';

export const STARTUP_AOIS = ['anza_borrego_01','st_helens_01'];
export const STARTUP_PROFILE = 'workstation';
export const STARTUP_BOUNDARY = 'Cold navigation through the first usable terrain presentation';
export const STARTUP_NETWORK = Object.freeze({offline:false,latency:100,
  downloadThroughput:1_250_000,uploadThroughput:1_250_000});
export const STARTUP_LIMITS = Object.freeze({first_usable_ms:10000,feedback_ms:1000,transferred_bytes:4*1024*1024});
export const STARTUP_KIND = 'frozen-startup-measurement';
export const STARTUP_WORKLOAD = Object.freeze({id:'initial-terrain-workbench',version:1,
  profile:STARTUP_PROFILE,aoi:STARTUP_AOIS,network:STARTUP_NETWORK,limits:STARTUP_LIMITS,boundary:STARTUP_BOUNDARY});
export const STARTUP_FILES = [
  'tools/release/capture_startup.mjs','tools/release/check_startup.mjs','tools/release/startup_observation.mjs',
  'tools/release/experience_identity.mjs','tools/capture/performance/reference_environment.mjs',
  'src/tilepipe/release_server.py','src/tilepipe/release_startup.py','tools/release/prepare_startup_evidence.py',
];

const hash = input => createHash('sha256').update(input).digest('hex');
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const integer = value => Number.isSafeInteger(value) && value >= 0;
const time = value => Number.isFinite(value) && value >= 0;
const same = (left,right) => JSON.stringify(left) === JSON.stringify(right);
const matches = (actual,expected) => !!expected && Object.entries(expected).every(([key,value]) => actual?.[key] === value);
const dense = value => Array.isArray(value) && value.length === Object.keys(value).length;

export async function startupContract() {
  const paths = [...STARTUP_FILES].sort();
  const entries = await Promise.all(paths.map(async path => [path,hash(await readFile(new URL('../../'+path,import.meta.url)))]));
  return {checkerHash:hash(JSON.stringify(Object.fromEntries(entries))),workloadId:STARTUP_WORKLOAD.id,
    workloadHash:hash(JSON.stringify(STARTUP_WORKLOAD)),limits:STARTUP_LIMITS};
}

export function requiredStartupFiles(aoi,descriptor) {
  const base = 'data/'+aoi+'/';
  return ['index.html','config.json','app.js','styles.css','workbench.css','look/opaque.json','look/additive.json',
    ...['tile.json','scene.json','startup.json',...descriptor.batches.map(row => row.file),
      ...descriptor.textures.map(row => row.file)].map(path => base+path)];
}

export function startupSurface(aoi,descriptor) {
  const sourceChunks = descriptor.batches.flatMap(row => row.chunks).sort((a,b) => a.id.localeCompare(b.id,'en-US'));
  const chunks = sourceChunks.map(({id,k,sha256,edge_sha256}) => ({id,k,sha256,edge_sha256}));
  const surface = {aoi,profile:STARTUP_PROFILE,generation:1,coverage:'refining',chunks,
    textures:descriptor.textures.map(row => row.sha256)};
  return {...surface,active_surface_id:hash(JSON.stringify(surface))};
}

function payloadBytes(chunks) {
  let encoded = 0;
  let decoded = 0;
  for (const chunk of chunks) {
    encoded += chunk.encodedBytes;
    decoded += chunk.bodyBytes;
  }
  return Math.max(encoded,decoded);
}

export function prePresentationBytes(row,cutoff) {
  if (row.startMs > cutoff) return 0;
  if (row.finish?.atMs <= cutoff) return row.finish.bytes;
  if (!row.response || row.response.atMs > cutoff) return 0;
  // The controlled candidate serves identity bytes. Chromium may report zero
  // encodedDataLength per callback, so decoded body bytes are also recorded.
  return row.response.headerBytes + payloadBytes(row.chunks.filter(chunk => chunk.atMs <= cutoff));
}

export function checkStartupCase(row,{aoi,descriptor,runtimeFiles,reference,fixture=false}) {
  const errors = new Set();
  const require = (ok,label) => {if (!ok) errors.add(label);};
  if (!row || !descriptor || !runtimeFiles) return {status:'fail',errors:['missing_case_inputs']};
  const frame = row.frame ?? {};
  const {surface,scene,controls,framebuffer,drawingBuffer,viewport} = frame;
  const {endMs,feedbackMs,navStart,documentStart,documentWall,performanceOrigin,encodedTotal} = row;
  require(row.aoi === aoi && row.profile === STARTUP_PROFILE && descriptor.aoi === aoi,'wrong_context');
  require(row.capturedUtc && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(row.capturedUtc) &&
    Number.isFinite(Date.parse(row.capturedUtc)),'missing_capture_time');
  require(matches(row.networkConditions,STARTUP_NETWORK) && Object.keys(row.networkConditions).length === 4 &&
    row.cacheDisabled === true && row.serviceWorkersBlocked === true,'shape_or_cold_cache');
  require(time(navStart) && time(documentStart) && documentStart >= navStart && documentStart-navStart <= .05 &&
    time(documentWall) && time(performanceOrigin) && Math.abs(documentWall*1000-performanceOrigin) <= 50,'navigation_clock');
  require(time(endMs) && time(feedbackMs) && time(frame.submittedMs) && feedbackMs <= frame.submittedMs &&
    frame.submittedMs < endMs && endMs <= STARTUP_LIMITS.first_usable_ms && feedbackMs <= STARTUP_LIMITS.feedback_ms &&
    row.feedbackText === 'Checking graphics and loading available places…','presentation_or_feedback_timing');
  require(matches(viewport,REFERENCE_LAYOUT.viewport) && drawingBuffer?.dpr === 1 && integer(drawingBuffer?.width) &&
    integer(drawingBuffer?.height) && drawingBuffer.width > 0 && drawingBuffer.height > 0 &&
    drawingBuffer.width <= viewport.width && drawingBuffer.height <= viewport.height &&
    frame.visibility === 'visible' && frame.hasFocus === true && row.visibilityChanges?.length === 0,'foreground_viewport');
  require(scene?.calls > 0 && scene?.triangles > 0 && integer(scene?.calls) && integer(scene?.triangles) &&
    frame.contours === true && frame.qualityLabel === 'Overview terrain' && frame.qualityVisible === true &&
    frame.canvasVisible === true && controls?.canvasFocus === true &&
    controls?.fitEnabled === true && controls?.contextEnabled === true,'terrain_controls_unavailable');
  require(dense(framebuffer) && framebuffer.length === 15 && framebuffer.every(sample =>
    dense(sample) && sample.length === 4 && sample.every(channel => integer(channel) && channel <= 255)) &&
    new Set(framebuffer.map(sample => sample.join(','))).size >= 3 && frame.glError === 0,'no_gpu_rendered_terrain_readback');

  const expectedSurface = startupSurface(aoi,descriptor);
  const {chunks} = expectedSurface;
  require(digest(frame.surfaceId) && integer(frame.frameId) && frame.frameId > 0 && frame.coverage === 'refining' &&
    chunks.length === 16 && new Set(chunks.map(row => row.id)).size === 16 &&
    frame.surfaceId === expectedSurface.active_surface_id &&
    Object.entries(expectedSurface).every(([key,value]) => same(surface?.[key],value)),'wrong_coarse_surface');

  const input = row.input ?? {};
  const pose = value => dense(value) && value.length === 3 && value.every(Number.isFinite);
  require(input.key === 'ArrowLeft' && input.trusted === true && input.surfaceId === frame.surfaceId &&
    time(input.atMs) && input.atMs >= endMs && input.atMs-endMs <= 2000 &&
    pose(input.before) && pose(input.after) && !same(input.before,input.after),'no_operable_initial_camera');
  require(row.settled?.coverage === 'settled' && row.settled?.aoi === aoi &&
    row.settled?.profile === STARTUP_PROFILE && digest(row.settled?.active_surface_id) &&
    row.settled.active_surface_id !== frame.surfaceId &&
    pose(row.settledPose) && pose(input.after) &&
    row.settledPose.every((coordinate,index) => Math.abs(coordinate-input.after[index]) < .0001),'refinement_or_camera_handoff');

  const requests = row.requests;
  const required = requiredStartupFiles(aoi,descriptor);
  if (!dense(requests) || !requests.length || requests.length > 500) {
    return {status:'fail',errors:[...errors,'invalid_network_ledger']};
  }
  const seen = new Set();
  const complete = new Map();
  let total = 0;
  let partial = 0;
  for (const request of requests) {
    if (!request || typeof request.id !== 'string' || seen.has(request.id) ||
        !time(request.startMs) || request.startMs > endMs || typeof request.path !== 'string') {
      errors.add('invalid_or_duplicate_early_request');
      continue;
    }
    require(Object.hasOwn(runtimeFiles,request.path) &&
      !/^(?:media|library|report|unity|evidence)\/|\/entities\/|\/terrain_c\d_\d_lod|\.blend$/.test(request.path) &&
      !/\/terrain_(?:height|nao)\./.test(request.path),'unexpected_early_request');
    seen.add(request.id);
    const {response,finish,chunks} = request;
    const validChunks = dense(chunks) && chunks.every((chunk,index) => time(chunk.atMs) &&
      chunk.atMs >= (index ? chunks[index-1].atMs : response?.atMs ?? request.startMs) &&
      integer(chunk.encodedBytes) && integer(chunk.bodyBytes));
    require(validChunks && (!chunks.length || response),'incomplete_transfer_events');
    if (!validChunks) continue;
    if (response) {
      require(time(response.atMs) && response.atMs - request.startMs >= STARTUP_NETWORK.latency - 10 &&
        response.status === 200 &&
        integer(response.headerBytes) && response.headerBytes > 0 && response.cached === false &&
        response.encoding === 'identity','cache_or_response_scope');
    }
    if (finish) {
      // Chromium records wire completion before some renderer deliveries, including responseReceived.
      require(!!response && time(finish.atMs) && finish.atMs - request.startMs >= STARTUP_NETWORK.latency - 10 &&
        integer(finish.bytes) && finish.bytes >= response.headerBytes +
          payloadBytes(chunks) &&
        request.sha256 === runtimeFiles[request.path],'finished_bytes_or_source_digest');
      if (finish.atMs <= endMs) complete.set(request.path,request.sha256);
    } else {
      require(response === null || request.sha256 === runtimeFiles[request.path],'inflight_source_digest');
    }
    const bytes = prePresentationBytes(request,endMs);
    if (!finish || finish.atMs > endMs) partial += bytes;
    total += bytes;
  }
  require(required.every(path => complete.get(path) === runtimeFiles[path] && digest(runtimeFiles[path])),
    'startup_dependency_bytes_incomplete');
  require(integer(total) && total > 0 && total <= STARTUP_LIMITS.transferred_bytes &&
    encodedTotal === total && row.partialBytes === partial,'startup_transfer_limit_or_accounting');
  const headers = requests.reduce((sum,request) => sum +
    (request?.response?.atMs <= endMs && integer(request.response.headerBytes) ? request.response.headerBytes : 0),0);
  require(total-headers <= STARTUP_NETWORK.downloadThroughput*(endMs/1000+.05),'transfer_exceeds_shaped_link');

  if (!fixture) {
    const observed = row.environment;
    const hardware = observed?.hardware;
    const idle = observed?.idle;
    require(matches(observed,reference),'reference_identity');
    require(dense(idle?.intervalsMs) && idle.intervalsMs.length >= 120 &&
      idle.intervalsMs.every(value => Number.isFinite(value) && value > 0) &&
      Math.abs(1000/[...idle.intervalsMs].sort((a,b)=>a-b)[Math.floor(idle.intervalsMs.length/2)]-idle.refreshHz) < .001,
      'reference_cadence_trace');
    const qualified = qualifyReference({device:hardware,displays:observed?.displays,idle,
      observed:{...viewport,drawingBuffer,renderer:frame.renderer,rendererSource:frame.rendererSource,
        visibility:frame.visibility,hasFocus:frame.hasFocus}});
    require(qualified.hardware && qualified.cadence && qualified.viewport && qualified.foreground,'reference_environment');
  }
  require(dense(row.errors) && row.errors.length === 0,'browser_errors');
  return {status:errors.size ? 'fail' : 'pass',errors:[...errors],
    values:{first_usable_ms:endMs,feedback_ms:feedbackMs,transferred_bytes:total},
    active_surface_id:frame.surfaceId,partial_bytes:partial,captured_utc:row.capturedUtc};
}
