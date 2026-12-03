import {createHash} from 'node:crypto';
import {readFile, stat, writeFile} from 'node:fs/promises';
import {parseArgs} from 'node:util';
import {pathToFileURL} from 'node:url';
import {evaluateResources} from '../capture/performance/resources.mjs';

const cell = row => `${row?.aoi}/${row?.profile}`;
const same = (a,b) => JSON.stringify(a) === JSON.stringify(b);
const natural = n => Number.isSafeInteger(n) && n >= 0;
const chunkPath = /\/terrain_(c[0-3]_[0-3])_lod[0-4]\.glb$/;
const heap = row => row?.status === 'estimated' ?
  row.scope === 'browser JS heap' && natural(row.usedBytes) && row.usedBytes > 0 &&
    natural(row.totalBytes) && row.totalBytes >= row.usedBytes :
  row?.status === 'unavailable' && typeof row.reason === 'string' && row.reason.length > 0;
const sameTarget = (observed,expected) => Array.isArray(observed)&&observed.length===3&&
  observed.every((value,index)=>Number.isFinite(value)&&Math.abs(value-expected[index])<.0001);
export const hasJsHeapObservation = measurements => heap(measurements?.before)&&heap(measurements?.after);

function verifySurface(surface, plan) {
  const want = plan.contexts[cell(surface)];
  const coverage = surface?.coverage;
  if (!want || !['refining','settled'].includes(coverage) || !Number.isSafeInteger(surface.generation) ||
      surface.generation <= 0 || !Array.isArray(surface.chunks)) return false;
  const chunks = list => list.map(({id,k,sha256,edge_sha256})=>({id,k,sha256,edge_sha256}));
  const expected = {aoi:surface.aoi,profile:surface.profile,generation:surface.generation,coverage,
    chunks:chunks(want[coverage]),textures:want[coverage+'Textures']};
  return same(chunks(surface.chunks),expected.chunks) && same(surface.textures,expected.textures) &&
    surface.active_surface_id === createHash('sha256').update(JSON.stringify(expected)).digest('hex');
}

function verifyFrames(trace, plan, enforceBudget=true) {
  if (!Array.isArray(trace?.frames) || !trace.frames.length || trace.frames.length>2400 || trace.overflow ||
      !hasJsHeapObservation(trace.jsHeap)) return false;
  for(const [index,frame] of trace.frames.entries()) {
    const surface=frame.surface;
    if(!verifySurface(surface,plan) || frame.activeSurfaceId!==surface.active_surface_id ||
       cell(frame.context)!==cell(surface) || frame.context.generation!==surface.generation ||
       frame.context.coverage!==surface.coverage || !Number.isFinite(frame.timestampMs) ||
       !Number.isFinite(frame.cpuSubmissionMs) || frame.cpuSubmissionMs<0 ||
       (index>0&&(trace.frames[index-1].frameId+1!==frame.frameId || trace.frames[index-1].timestampMs>=frame.timestampMs))) return false;
    const resources=frame.resources;
    try {
      const checked=evaluateResources(resources,plan.contexts[cell(frame.context)].budget,resources.inventory);
      if ((enforceBudget&&checked.status!=='pass') || resources.status!=='current' ||
          frame.whole.triangles!==checked.totals.frameTriangles || frame.whole.calls!==checked.totals.draws ||
          !resources.passes.some(row=>row.id==='composite'&&row.draws>0)) return false;
    } catch {
      return false;
    }
  }
  return true;
}

function requests(rows,aoi, count) {
  return Array.isArray(rows)&&rows.length===count&&new Set(rows.map(row=>row.chunkId)).size===count&&
    rows.every((row,index)=>typeof row.path==='string' && row.path.includes(`/data/${aoi}/`) &&
      row.path.match(chunkPath)?.[1]===row.chunkId && Number.isFinite(row.timeMs) &&
      (index===0||rows[index-1].timeMs<row.timeMs));
}

export function checkStreamingDiagnostics(raw,plan) {
  const errors=[];
  if(raw?.schema!==1||raw.kind!=='interactive-streaming-diagnostics'||raw.scope!=='software-browser-observation'||
     raw.failure||!raw.browser||raw.contentId!==plan.contentId||raw.checkerHash!==plan.checkerHash||
     !['before','after'].every(stage=>raw[stage]?.contentId===plan.contentId &&
       raw[stage].checkerHash===plan.checkerHash && raw[stage].contentManifestSha256===plan.contentManifestSha256 &&
       raw[stage].verifiedRuntimeFiles===plan.runtimeFiles))
    return {status:'fail',errors:['unbound_streaming_diagnostics']};
  const phases = raw.movement;
  if(!Array.isArray(phases)||phases.length!==2||!same(phases.map(row=>cell(row.context)),[cell(plan.first),cell(plan.second)]))
    errors.push('incomplete_both_aoi_movement_cases');
  else for(const trace of phases) {
    const {aoi}=trace.context;
    const {before,after}=trace.movement??{};
    const valid=Array.isArray(before)&&before.length===3&&Array.isArray(after)&&after.length===3&&
      [...before,...after].every(Number.isFinite)&&!same(before,after)&&
      requests(trace.control,aoi,5)&&requests(trace.requests,aoi,5)&&
      same(trace.control.slice(0,4).map(row=>row.chunkId),trace.requests.slice(0,4).map(row=>row.chunkId))&&
      trace.control[4].chunkId!==trace.requests[4].chunkId&&
      verifyFrames(trace,plan)&&trace.frames.some(row=>row.context.coverage==='refining'&&sameTarget(row.camera?.target,after))&&
      trace.settled?.surface?.coverage==='settled'&&cell(trace.settled.surface)===cell(trace.context)&&
      verifySurface(trace.settled.surface,plan)&&trace.frames.some(row=>row.activeSurfaceId===trace.settled.surface.active_surface_id&&
        sameTarget(row.camera?.target,after))&&sameTarget(trace.settled.target,after);
    if(!valid) errors.push(`movement_shader_or_coverage_unproven:${aoi}`);
  }
  const rapid=raw.rapidSwitch;
  if(!rapid||cell(rapid.local)!==cell(plan.first)||cell(rapid.alternate)!==cell(plan.second)||
     cell(rapid.returned)!==cell({aoi:plan.first.aoi,profile:plan.second.profile})||
     !natural(rapid.heldRequests?.length)||rapid.heldRequests.length<1||rapid.heldRequests.length>4||
     !requests(rapid.heldRequests,rapid.alternate.aoi,rapid.heldRequests.length)||
     !verifyFrames(rapid,plan)||!verifySurface(rapid.superseded,plan)||!verifySurface(rapid.terminal,plan)||
     cell(rapid.superseded)!==cell(rapid.alternate)||rapid.superseded.coverage!=='refining'||
     cell(rapid.terminal)!==cell(rapid.returned)||rapid.terminal.coverage!=='settled'||
     rapid.terminal.generation!==rapid.superseded.generation+1||
     !rapid.frames.some(row=>row.activeSurfaceId===rapid.superseded.active_surface_id)||
     !rapid.frames.some(row=>cell(row.context)===cell(rapid.local)&&
       row.context.generation<rapid.superseded.generation&&row.context.coverage==='settled')||
     rapid.frames.at(-1).activeSurfaceId!==rapid.terminal.active_surface_id||
     rapid.frames.some(row=>row.context.generation===rapid.superseded.generation&&row.context.coverage==='settled'))
    errors.push('rapid_switch_or_supersession_unproven');
  const debug=raw.debug;
  if(!debug||cell(debug.local)!==cell(plan.first)||!verifyFrames(debug,plan,false)||
     !debug.frames.some(row=>row.effective.debug==='wireframe'&&row.resources.passes.some(
       pass=>pass.id==='debug-wireframe'&&pass.draws>0))||
     !debug.frames.some(row=>row.effective.debug==='lod'&&Number.isFinite(row.lodTint)&&row.lodTint>0))
    errors.push('separate_wireframe_or_lod_diagnostic_unproven');
  return {status:errors.length?'fail':'pass',errors,
    movementCases:phases?.length??0,rapidFrames:rapid?.frames?.length??0,debugFrames:debug?.frames?.length??0};
}

async function readBounded(path, cap) {
  const info=await stat(path);
  if(!info.isFile()||info.size>cap) throw new Error('Streaming diagnostic input exceeds its bound');
  return JSON.parse(await readFile(path,'utf8'));
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href) {
  const {values}=parseArgs({options:{raw:{type:'string'},plan:{type:'string'},out:{type:'string'}}});
  const raw=await readBounded(values.raw,64*1024*1024);
  const plan=await readBounded(values.plan,1024*1024);
  const verdict=checkStreamingDiagnostics(raw,plan);
  await writeFile(values.out,JSON.stringify(verdict)+'\n',{flag:'wx'});
  process.exitCode=verdict.status==='pass'?0:1;
}
