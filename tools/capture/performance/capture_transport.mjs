const LANES = ['frames','schedule','samples','queryRecords'];
const MAX_BATCH_ROWS = 512;
const MAX_BATCH_CHARS = 4 * 1024 * 1024;

// A sustained result must stay in the page until collection ends. Returning
// the entire nested object by value can destroy the evaluation context.
export async function readCaptureOutcome(handle) {
  const {outcome,lengths} = await handle.evaluate(value=>{
    const capture = value.capture;
    if (!capture) return {outcome:value,lengths:null};
    return {
      outcome:{...value,capture:{...capture,trace:{...capture.trace,frames:[],schedule:[]},samples:[],queryRecords:[]}},
      lengths:{frames:capture.trace.frames.length,schedule:capture.trace.schedule.length,
        samples:capture.samples.length,queryRecords:capture.queryRecords.length},
    };
  });
  if (lengths === null) return outcome;
  const {trace,samples,queryRecords} = outcome.capture;
  const destination = {frames:trace.frames,schedule:trace.schedule,samples,queryRecords};
  const total = Math.max(...Object.values(lengths));
  for (let start=0; start<total;) {
    let count = Math.min(MAX_BATCH_ROWS,total-start);
    let serialized = null;
    while (count > 0 && serialized === null) {
      serialized = await handle.evaluate(({capture}, {start,count,ceiling})=>{
        const end = start+count;
        const rows = JSON.stringify({
          frames:capture.trace.frames.slice(start,end),schedule:capture.trace.schedule.slice(start,end),
          samples:capture.samples.slice(start,end),queryRecords:capture.queryRecords.slice(start,end),
        });
        return rows.length <= ceiling ? rows : null;
      },{start,count,ceiling:MAX_BATCH_CHARS});
      if (serialized === null) count = Math.floor(count/2);
    }
    if (serialized === null) throw new Error('One capture row exceeds the result transport bound');
    const batch = JSON.parse(serialized);
    for (const lane of LANES) {
      const expected = Math.max(0,Math.min(count,lengths[lane]-start));
      if (!Array.isArray(batch[lane]) || batch[lane].length !== expected)
        throw new Error(`Incomplete capture batch at ${start} in ${lane}`);
      destination[lane].push(...batch[lane]);
    }
    start += count;
  }
  return outcome;
}

export function observeCaptureLifecycle(browser,page,phase) {
  const events = [];
  let omitted = 0;
  const record = event => {
    if (events.length < 32) events.push({event,phase:phase(),clockMs:performance.now()});
    else omitted++;
  };
  page.on('framenavigated',frame=>{
    if (frame === page.mainFrame()) record('main-frame-navigated');
  });
  page.on('crash',()=>record('page-crash'));
  page.on('close',()=>record('page-close'));
  browser.on('disconnected',()=>record('browser-disconnected'));
  return ()=>({events:[...events],omitted});
}
