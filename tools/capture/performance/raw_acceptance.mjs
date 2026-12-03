// Release intake consumes raw observations and an independently prepared plan.
import {evaluateTimingTrace,evaluateSustainedTrace} from './timing.mjs';
import {evaluateResources} from './resources.mjs';
import {qualifyReference} from './reference_environment.mjs';
import {WORKLOADS,AOIS,PROFILES} from './workloads.mjs';
import {denseArray,digest} from './validation.mjs';
import {expectedQueryId} from './queries.mjs';
import {createHash} from 'node:crypto';
import {captureRuntimePrerequisites} from './content_binding.mjs';

const matches = (actual,expected) => expected && Object.entries(expected).every(([key,value])=>actual?.[key]===value);
const equalNumber = (a,b) => Number.isFinite(a)&&Number.isFinite(b)&&Math.abs(a-b)<.001;
const sameCamera = (actual,expected) => expected && ['position','quaternion','projection','target'].every(key=>
  denseArray(expected[key])&&expected[key].length===({position:3,quaternion:4,projection:16,target:3})[key]&&
  denseArray(actual?.[key])&&actual[key].length===expected[key].length&&
  actual[key].every((value,index)=>Number.isFinite(value)&&Math.abs(value-expected[key][index])<1e-8));

export function evaluateRawCapture(raw,plan) {
  const errors=new Set(),fail=reason=>errors.add(reason);
  const workload=WORKLOADS.find(value=>value.id===plan?.workloadId);
  const runtime=plan?.runtimeFiles;
  if(!workload||!AOIS.includes(plan?.aoi)||!PROFILES.includes(plan?.profile)||!['short','sustained'].includes(plan?.duration)||
    !['contentId','contentManifestSha256','checkerHash','workloadHash','activeSurfaceId'].every(key=>digest(plan?.[key]))||
    !runtime||typeof runtime!=='object'||Array.isArray(runtime)||
    !Number.isSafeInteger(plan.verifiedRuntimeFiles)||plan.verifiedRuntimeFiles!==Object.keys(runtime).length||
    !Object.values(runtime).every(digest)||captureRuntimePrerequisites(plan.aoi).some(path=>!Object.hasOwn(runtime,path))||
    !plan.layout?.viewport||!plan.layout?.drawingBuffer||!plan.reference||!plan.resourceInventory||!plan.budget||
    !['device','browser','browserVersion','renderer'].every(key=>typeof plan.reference[key]==='string'&&plan.reference[key].trim())||
    !['viewport','drawingBuffer'].every(key=>['width','height','dpr'].every(field=>
      Number.isFinite(plan.layout[key][field])&&plan.layout[key][field]>0)))
    return {status:'unavailable',errors:['invalid_independent_capture_plan']};
  const workloadHash=createHash('sha256').update(JSON.stringify(workload)).digest('hex');
  if(plan.workloadHash!==workloadHash||!sameCamera(plan.camera,plan.camera))
    return {status:'unavailable',errors:['invalid_workload_or_camera_plan']};
  if(raw?.kind!=='raw-renderer-capture'||raw.version!==1||raw.scope!=='reference'||raw.captureFailure||
    !denseArray(raw.errors)||raw.errors.length)fail('capture_not_successful_reference');
  for(const key of ['contentId','checkerHash','workloadHash','activeSurfaceId','aoi','profile'])
    if(raw?.[key]!==plan[key])fail('capture_identity_mismatch');
  for(const stage of ['before','after']) {
    const binding=raw?.contentBinding?.[stage];
    if(binding?.contentId!==plan.contentId||binding?.checkerHash!==plan.checkerHash||
      binding?.contentManifestSha256!==plan.contentManifestSha256||binding?.verifiedRuntimeFiles!==plan.verifiedRuntimeFiles)
      fail('capture_runtime_bytes_unbound');
  }
  const browser=raw?.contentBinding?.browser, browserFiles=browser?.files;
  if(!browserFiles||typeof browserFiles!=='object'||Array.isArray(browserFiles)||browser?.duringTimingRequests!==0||
    captureRuntimePrerequisites(plan.aoi).some(path=>!Object.hasOwn(browserFiles,path))||
    Object.entries(browserFiles).some(([path,sha])=>!Object.hasOwn(runtime,path)||runtime[path]!==sha))
    fail('capture_browser_bytes_unbound');
  if(raw?.workload?.id!==workload.id)fail('workload_identity_mismatch');
  if(createHash('sha256').update(JSON.stringify(raw?.workload??null)).digest('hex')!==workloadHash)
    fail('workload_payload_mismatch');
  const trace=raw?.trace,env=trace?.environment;
  if(!matches(env,plan.reference))fail('reference_identity_mismatch');
  const qualification=qualifyReference({device:env?.hardwareEvidence,displays:env?.displayModes,
    idle:env?.idleCadence,observed:env},plan.layout);
  if(Object.values(qualification).some(value=>value!==true)||!matches(env?.qualification,qualification))
    fail('reference_not_qualified');
  const idle=env?.idleCadence?.intervalsMs;
  if(!denseArray(idle)||idle.length<120||!idle.every(value=>Number.isFinite(value)&&value>0)||
    !equalNumber(1000/[...idle].sort((a,b)=>a-b)[Math.floor(idle.length/2)],env.idleCadence.refreshHz))
    fail('idle_cadence_not_supported');
  const samples=raw?.samples,frames=trace?.frames;
  if(!denseArray(samples)||!denseArray(frames)||samples.length<600||samples.length!==frames.length||
    !denseArray(raw?.queryRecords))return {status:'unavailable',errors:[...errors,'incomplete_raw_frame_evidence']};
  const queries=new Map(raw.queryRecords.map(q=>[q?.frameId,q]));
  if(queries.size!==raw.queryRecords.length)fail('duplicate_query_records');
  const first=samples[0]?.frameId;
  for(let offset=1;offset<=60;offset++){
    const frameId=String(first-offset),query=queries.get(frameId);
    if(first-offset<1||query?.queryId!==expectedQueryId(frameId))fail('warmup_query_evidence_missing');
  }
  let peakTextureBytes=0,peakTriangles=0;
  const expectedDisplay=workload.display==='opaque'?'flat-opaque':'optical-additive';
  const terminal=raw.terminalSample;
  if(terminal?.mode!=='scene'||terminal.activeSurfaceId!==plan.activeSurfaceId||
    !matches(terminal.context,{aoi:plan.aoi,profile:plan.profile,coverage:'settled'})||
    terminal.context?.generation!==samples[0]?.context?.generation||
    !matches(terminal.drawingBuffer,plan.layout.drawingBuffer)||
    !matches(terminal.viewport,{width:plan.layout.viewport.width,height:plan.layout.viewport.height})||
    !sameCamera(terminal.camera,plan.camera))fail('terminal_frame_context');
  for(let i=0;i<samples.length;i++){
    const sample=samples[i],frame=frames[i],next=samples[i+1]??raw.terminalSample;
    if(!Number.isSafeInteger(sample?.frameId)||sample.frameId<1||next?.frameId!==sample.frameId+1||
      frame?.frameId!==String(sample.frameId)||!equalNumber(frame.startMs,sample.timestampMs-samples[0].timestampMs)||
      !equalNumber(frame.intervalMs,next?.timestampMs-sample.timestampMs))fail('raw_frame_continuity');
    if(sample?.mode!=='scene'||sample.activeSurfaceId!==plan.activeSurfaceId||sample.foreground!==true||
      next?.foreground!==true||sample.visibilityEpoch!==next.visibilityEpoch||
      !matches(sample.context,{aoi:plan.aoi,profile:plan.profile,coverage:'settled'})||
      !Number.isSafeInteger(sample.context?.generation)||sample.context.generation<1||
      sample.context?.generation!==samples[0].context?.generation||
      !matches(sample.drawingBuffer,plan.layout.drawingBuffer)||
      !sameCamera(sample.camera,plan.camera)||
      !matches(sample.viewport,{width:plan.layout.viewport.width,height:plan.layout.viewport.height}))fail('raw_frame_context');
    const query=queries.get(frame?.frameId);
    if(!query||query.queryId!==expectedQueryId(frame.frameId)||frame.queryId!==query.queryId||
      query.gpuStatus!==frame.gpuStatus||query.gpuMs!==frame.gpuMs)fail('raw_query_mismatch');
    const effective=sample?.effective;
    if(effective?.baseMap!==workload.baseMap||effective.display!==expectedDisplay||effective.actualSessionBlend!==null||effective.debug!=='none'||
      !effective.overlays||Object.keys(effective.overlays).length!==6||
      !['contours','grid','entities','scatter','streams','state'].every(key=>
        effective.overlays[key]===workload.overlays.includes(key)))fail('ineffective_workload');
    const entities=sample?.entities;
    if(!denseArray(entities))fail('missing_entity_submissions');
    else if(workload.heroCount===0){if(entities.length)fail('unexpected_entity_submissions');}
    else{
      const hero=plan.heroAsset;
      if(!hero||!digest(hero.payloadHash)||!Number.isSafeInteger(hero.revision)||!Number.isSafeInteger(hero.lod)||
        !Number.isSafeInteger(hero.triangles)||hero.triangles<1||
        entities.length!==1||entities[0].id!==hero.id||entities[0].revision!==hero.revision||
        entities[0].lod!==hero.lod||entities[0].payloadHash!==hero.payloadHash||entities[0].count!==1||
        entities[0].materialPath!=='pbr'||entities[0].frameId!==sample.frameId||entities[0].triangles!==hero.triangles)
        fail('hero_submission_mismatch');
    }
    try{
      const resources=sample.resources;
      if(resources?.status!=='current'||!denseArray(resources.errors)||resources.errors.length)throw new Error();
      const evaluated=evaluateResources(resources,plan.budget,plan.resourceInventory);
      if(evaluated.status!=='pass')fail('resource_budget_failure');
      if(workload.heroCount===0?evaluated.totals.entityTriangles!==0:
        evaluated.totals.entityTriangles<(plan.heroAsset?.triangles??Infinity))fail('entity_triangle_mismatch');
      const scenePasses=resources.passes.filter(pass=>pass.id!=='composite'&&pass.id!=='debug-heatmap');
      if(sample.whole?.calls!==evaluated.totals.draws||sample.whole?.triangles!==evaluated.totals.frameTriangles||
        sample.scene?.calls!==scenePasses.reduce((total,pass)=>total+pass.draws,0)||
        sample.scene?.triangles!==scenePasses.reduce((total,pass)=>total+pass.triangles,0)||
        sample.scene.calls>=sample.whole.calls)fail('unreconciled_whole_frame');
      peakTextureBytes=Math.max(peakTextureBytes,evaluated.totals.textureBytes);
      peakTriangles=Math.max(peakTriangles,evaluated.totals.frameTriangles);
    }catch{fail('incomplete_resource_evidence');}
  }
  let timing;
  try{timing=plan.duration==='sustained'?evaluateSustainedTrace(trace):evaluateTimingTrace(trace);}
  catch{timing={status:'unavailable'};}
  if(timing.status!=='pass')fail('timing_not_passed');
  return {status:errors.size?'fail':'pass',errors:[...errors],timing,
    frames:samples.length,peakTextureBytes,peakTriangles};
}
