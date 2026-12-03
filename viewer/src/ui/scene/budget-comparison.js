import {button,element} from '../components/controls.js';

const PROFILE_ORDER = ['workstation','integrated_laptop','mobile_ar'];
const DEFAULT_LABELS = {workstation:'Workstation',integrated_laptop:'Laptop',mobile_ar:'Mobile AR'};
const number = (value,unit='') => Number.isFinite(value)
  ? value.toLocaleString('en-US',{maximumFractionDigits:2})+unit : 'Unavailable';
const compact = value => Number.isFinite(value)
  ? Intl.NumberFormat('en-US',{notation:'compact',maximumFractionDigits:1}).format(value) : '?';

export function createBudgetComparison({onUse,onEvidence,profileLabels=DEFAULT_LABELS,placeLabels={}}) {
  const points = element('div',{class:'wb-budget-points',role:'group','aria-label':'Reference budget presets'});
  const place = element('p',{class:'wb-muted wb-budget-place'});
  const condition = element('p',{class:'wb-muted'},"Prepared reference using each profile's nominal projection.");
  const heading = element('h3',{});
  const scope = element('p',{class:'wb-muted'});
  const facts = element('dl',{class:'wb-budget-facts'});
  const use = button('Use budget',()=>act(onUse));
  const evidence = button('View evidence',()=>act(onEvidence));
  const previous = button('Previous',()=>choose(-1),{'aria-label':'Previous reference budget'});
  const next = button('Next',()=>choose(1),{'aria-label':'Next reference budget'});
  const position = element('span',{});
  const stepper = element('div',{class:'wb-budget-stepper',hidden:true},previous,position,next);
  const notice = element('div',{class:'wb-visually-hidden',role:'status'});
  const details = element('section',{class:'wb-budget-detail','aria-label':'Selected reference budget'},heading,scope,facts,
    element('div',{class:'wb-tool-group'},use,evidence));
  const node = element('details',{class:'wb-disclosure wb-detail-tool wb-budget-comparison',hidden:true},
    element('summary',{},'Compare budgets'),place,points,stepper,condition,details,notice);
  let rows=[],state={},sourceAoi=null,sourceContext=null,selected=null,reference,controls=[],detailKey;
  const label = id => profileLabels instanceof Map ? (profileLabels.get(id) ?? DEFAULT_LABELS[id] ?? id)
    : (profileLabels[id] ?? DEFAULT_LABELS[id] ?? id);
  const placeLabel = id => placeLabels instanceof Map ? (placeLabels.get(id) ?? id) : (placeLabels[id] ?? id);
  const matchesRendered = () => !!sourceAoi && Number.isSafeInteger(sourceContext?.generation) &&
    sourceContext.generation > 0 && typeof sourceContext.activeSurfaceId === 'string' &&
    sourceContext.activeSurfaceId.length > 0 && ['aoi','generation','activeSurfaceId'].every(key =>
      sourceContext[key] === state.renderedContext?.[key]);
  const samePlace = () => matchesRendered() && sourceAoi === state.aoi;
  function act(callback) { if (samePlace() && rows.some(row=>row.profile===selected)) callback?.(sourceAoi,selected); }
  function choose(delta) {
    const index = rows.findIndex(row=>row.profile===selected);
    select(rows[Math.max(0,Math.min(rows.length-1,index+delta))]?.profile);
  }
  function select(profile) {
    if (!rows.some(row=>row.profile===profile)) return;
    selected=profile;render();notice.textContent=label(profile)+' reference selected';
  }
  function render() {
    const row=rows.find(item=>item.profile===selected);
    if (node.hidden!==!row) node.hidden=!row;
    if (!row) return;
    const index=rows.indexOf(row);
    const requested=sourceAoi===state.aoi && selected===state.contentProfile;
    const rendered=matchesRendered() && selected===state.renderedContext?.contentProfile;
    const loading=requested && state.contextRequest?.status==='loading';
    const failed=requested && state.contextRequest?.status==='failed';
    const status=!matchesRendered() ? 'Reference context does not match the current scene. Actions unavailable.' : failed ? 'Requested profile could not load.' : loading && !rendered ? 'Requested profile is loading.' :
      rendered ? 'Active profile: '+state.renderedContext.coverage+'. Values below remain nominal references.' :
        'Reference comparison; this profile is not currently rendered.';
    const location=!sourceAoi ? 'Reference origin unavailable.' : !matchesRendered() ?
      'Retained reference for '+placeLabel(sourceAoi)+'. Current scene: '+placeLabel(state.renderedContext?.aoi ?? 'unavailable')+'.' :
      samePlace() ? 'Reference for '+placeLabel(sourceAoi)+'.' :
      'Retained reference for '+placeLabel(sourceAoi)+'. Waiting for '+placeLabel(state.aoi)+'.';
    const caption=location+' Warning boundary: 4 px.';
    if (place.textContent!==caption) place.textContent=caption;
    const hideStepper=!(state.inputCapabilities?.touch || state.inputCapabilities?.coarsePointer);
    if (stepper.hidden!==hideStepper) stepper.hidden=hideStepper;
    if (previous.disabled!==(index===0)) previous.disabled=index===0;
    if (next.disabled!==(index===rows.length-1)) next.disabled=index===rows.length-1;
    const progress=(index+1)+' / '+rows.length;
    if (position.textContent!==progress) position.textContent=progress;
    for (const entry of controls) {
      const pressed=String(entry.profile===selected);
      if (entry.button.getAttribute('aria-pressed')!==pressed) entry.button.setAttribute('aria-pressed',pressed);
    }
    const key=JSON.stringify([row,sourceAoi,status,samePlace()]);
    if (key===detailKey) return;
    detailKey=key;
    heading.textContent=label(selected);
    scope.textContent=status;
    const fields=[['Terrain triangles',number(row.triangles)],['Encoded content',number(row.encodedBytes,' B')],
      ['Nominal projection bound',number(row.error,' px')],['Configured projection target',number(row.target,' px')],
      ['Draw limit',number(row.drawLimit)],['Texture residency limit',number(row.textureLimit,' B')]];
    facts.replaceChildren(...fields.flatMap(([name,value])=>[element('dt',{},name),element('dd',{},value)]));
    use.textContent='Use '+label(selected); evidence.textContent='Evidence for '+label(selected);
    use.disabled=evidence.disabled=!samePlace();
    use.title=evidence.title=samePlace()?'':'A matching reference and rendered place are required.';
  }
  return {element:node,update(sceneData,nextState) {
    state=nextState;
    sourceContext=sceneData.comparisonContext;
    sourceAoi=typeof sourceContext?.aoi === 'string' ? sourceContext.aoi : null;
    if (reference!==sceneData.comparisons) {
      reference=sceneData.comparisons;
      rows=Array.isArray(reference)?[...reference].sort((a,b)=>
        (PROFILE_ORDER.indexOf(a.profile)+1 || 99)-(PROFILE_ORDER.indexOf(b.profile)+1 || 99)):[];
      if (!rows.some(row=>row.profile===selected)) selected=state.renderedContext?.contentProfile ?? rows[0]?.profile;
      const keys=rows.map(row=>row.profile).join('|');
      if (controls.map(entry=>entry.profile).join('|')!==keys) {
        controls=rows.map(row=>{
          const title=element('span',{class:'wb-budget-point-name'},label(row.profile));
          const cost=element('span',{class:'wb-budget-point-value'});
          const error=element('span',{class:'wb-budget-point-value'});
          const control=button('',()=>select(row.profile),{'aria-label':label(row.profile)+' reference'});
          control.classList.add('wb-budget-point');control.append(title,cost,error);
          return {profile:row.profile,button:control,cost,error};
        });
        points.replaceChildren(...controls.map(entry=>entry.button));
      }
      for (const [index,entry] of controls.entries()) {
        const cost=compact(rows[index].triangles)+' tris', error=number(rows[index].error,' px');
        if (entry.cost.textContent!==cost) entry.cost.textContent=cost;
        if (entry.error.textContent!==error) entry.error.textContent=error;
      }
    }
    render();
  }};
}
