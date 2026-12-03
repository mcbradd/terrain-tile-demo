import {createHash} from 'node:crypto';
import {readFile, stat, writeFile} from 'node:fs/promises';
import {parseArgs} from 'node:util';
import {pathToFileURL} from 'node:url';
import {evaluateDisposal, evaluateResources} from '../capture/performance/resources.mjs';
import {denseArray, digest} from '../capture/performance/validation.mjs';

const key = context => `${context?.aoi}/${context?.profile}`;
const sum = (rows, field) => rows.reduce((total, row) => total + row[field], 0);
const natural = value => Number.isSafeInteger(value) && value >= 0;

export function checkDisposal(raw, plan) {
  const errors = [];
  const check = (condition, reason) => { if (!condition) errors.push(reason); };
  const transcript = raw?.transcript;
  const cycles = raw?.cycles;
  const {first, second, contexts, cacheAllowance} = plan ?? {};
  if (!contexts?.[key(first)] || !contexts?.[key(second)] || key(first) === key(second) ||
      !digest(plan?.contentId) || !digest(plan?.checkerHash) ||
      raw?.contentId !== plan.contentId || raw.checkerHash !== plan.checkerHash ||
      raw?.schema !== 2 || raw.kind !== 'integrated-headless-functional-resource-capture' ||
      raw.softwareWebGL !== true || typeof raw.browser !== 'string' || !raw.browser ||
      !denseArray(raw.browserErrors) || raw.browserErrors.length ||
      !denseArray(transcript) || transcript.length < 41 || transcript.length > 20_000 ||
      !denseArray(cycles) || cycles.length !== 20) {
    return {status:'fail',errors:['missing_or_stale_resource_transcript']};
  }
  if (!natural(plan.runtimeFiles) || plan.runtimeFiles === 0 || !['before','after'].every(phase => {
    const binding = raw.contentBinding?.[phase];
    return binding?.contentId === plan.contentId && binding.checkerHash === plan.checkerHash &&
      binding.verifiedRuntimeFiles === plan.runtimeFiles;
  })) return {status:'fail',errors:['unbound_resource_inventory']};
  const firstId = raw.baselineFrameId;
  const frames = new Map();
  const peakBytes = {};
  for (const [index, frame] of transcript.entries()) {
    const id = frame?.frameId;
    const context = frame?.context;
    const contextPlan = contexts[key(context)];
    const resources = frame?.resources;
    const surface = frame?.surface;
    if (!natural(firstId) || id !== firstId + index || !contextPlan || !surface ||
        frame.mode !== 'scene' || !['settled','refining'].includes(context.coverage) ||
        !natural(context.generation) || context.generation === 0 ||
        context.aoi !== surface.aoi || context.profile !== surface.profile ||
        context.generation !== surface.generation || context.coverage !== surface.coverage ||
        !denseArray(surface.chunks) || surface.chunks.length !== 16 || !denseArray(surface.textures)) {
      errors.push(`incomplete_resource_frame:${index}`);
      continue;
    }
    const {active_surface_id, ...identity} = surface;
    const surfaceHash = createHash('sha256').update(JSON.stringify(identity)).digest('hex');
    check(active_surface_id === surfaceHash && frame.activeSurfaceId === surfaceHash, `resource_surface_identity:${id}`);
    const expectedChunks = contextPlan[context.coverage];
    check(denseArray(expectedChunks) && expectedChunks.length === 16 &&
      surface.chunks.every((chunk, i) => chunk.id === expectedChunks[i].id &&
        chunk.k === expectedChunks[i].k && chunk.sha256 === expectedChunks[i].sha256),
    `incorrect_resource_chunk_set:${id}`);
    try {
      const counters = evaluateResources(resources, contextPlan.budget, resources.inventory);
      const pass = resources.passes.find(row => row.id === 'composite');
      check(counters.status === 'pass' && resources.status === 'current' && resources.errors.length === 0 &&
        pass?.draws > 0 && frame.whole.calls === counters.totals.draws &&
        frame.whole.triangles === counters.totals.frameTriangles &&
        frame.scene.calls === sum(resources.passes.filter(row=>row.id !== 'composite' && row.id !== 'debug-heatmap'),'draws') &&
        resources.counts.textures === resources.reconciledTextureHandles,
      `unreconciled_or_over_budget_resource_frame:${id}`);
      peakBytes[key(context)] = Math.max(peakBytes[key(context)] ?? 0, counters.totals.textureBytes);
    } catch {
      errors.push(`missing_resource_allocations:${id}`);
    }
    frames.set(id, frame);
  }
  const base = frames.get(firstId);
  check(base?.context.coverage === 'settled' && key(base?.context) === key(first), 'invalid_warmed_resource_baseline');
  let prior = base;
  const replay = [];
  for (const [index, cycle] of cycles.entries()) {
    const away = frames.get(cycle?.awayFrameId);
    const returned = frames.get(cycle?.returnedFrameId);
    if (!prior || !away || !returned || cycle.cycleId !== `switch-return-${index+1}` ||
        prior.frameId >= away.frameId || away.frameId >= returned.frameId ||
        key(away.context) !== key(second) || key(returned.context) !== key(first) ||
        away.context.coverage !== 'settled' || returned.context.coverage !== 'settled' ||
        away.context.generation !== prior.context.generation + 1 ||
        returned.context.generation !== away.context.generation + 1) {
      errors.push(`invalid_resource_cycle:${index}`);
      continue;
    }
    for (const [predecessor, successor] of [[prior,away],[away,returned]]) {
      const refining = transcript.slice(predecessor.frameId-firstId+1,successor.frameId-firstId).some(frame=>
        frame.context.coverage === 'refining' && frame.context.generation === successor.context.generation);
      check(refining,`missing_streaming_transition:${successor.frameId}`);
    }
    replay.push({cycleId:cycle.cycleId,...returned.resources.counts,disposed:returned.resources.status==='current'});
    prior = returned;
  }
  check(prior?.frameId === transcript.at(-1)?.frameId,'missing_resource_terminal_frame');
  try {
    const verdict = evaluateDisposal(base?.resources.counts,replay,cacheAllowance);
    errors.push(...verdict.errors);
  } catch {
    errors.push('invalid_resource_disposal_counts');
  }
  return {status:errors.length?'fail':'pass',errors:[...new Set(errors)].slice(0,100),
    cycles:replay.length,frames:transcript.length,peakBytes};
}

async function readBounded(path, cap) {
  const info = await stat(path);
  if (!info.isFile() || info.size > cap) throw new Error('Resource capture exceeds its evidence size limit');
  return JSON.parse(await readFile(path,'utf8'));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const {values} = parseArgs({options:{raw:{type:'string'},plan:{type:'string'},out:{type:'string'}}});
  const raw = await readBounded(values.raw,128*1024*1024);
  const plan = await readBounded(values.plan,1024*1024);
  const verdict = checkDisposal(raw,plan);
  await writeFile(values.out,JSON.stringify(verdict)+'\n',{flag:'wx'});
  process.exitCode = verdict.status === 'pass' ? 0 : 1;
}
