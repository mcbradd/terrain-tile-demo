// Only observable responses from the selected terrain directory enter this counter.
export function observeTerrainTransfers(root, signal, {
  timeline = globalThis.performance,
  Observer = globalThis.PerformanceObserver,
} = {}) {
  const started = timeline?.now();
  let bytes = 0;
  let observed = 0;
  let incomplete = false;
  let observer;

  function collect(entries) {
    for (const entry of entries) {
      if (entry.startTime < started || entry.responseEnd <= 0 || !entry.name.startsWith(root.href)) continue;
      if (!Number.isSafeInteger(entry.transferSize) || entry.transferSize < 0) {
        incomplete = true;
        continue;
      }
      observed += 1;
      bytes += entry.transferSize;
    }
  }

  if (!signal.aborted && Number.isFinite(started) && Observer?.supportedEntryTypes?.includes('resource')) {
    try {
      observer = new Observer((records, _owner, information) => {
        if (information?.droppedEntriesCount > 0) incomplete = true;
        collect(records.getEntries());
      });
      observer.observe({type:'resource'});
      signal.addEventListener('abort', () => observer.disconnect(), {once:true});
    } catch {
      observer?.disconnect();
      observer = undefined;
    }
  }

  return () => {
    if (!observer || signal.aborted) return null;
    collect(observer.takeRecords());
    return incomplete || !observed ? null : bytes;
  };
}

export function observeJsHeap(timeline = globalThis.performance) {
  const memory = timeline?.memory;
  if (!Number.isSafeInteger(memory?.usedJSHeapSize) || memory.usedJSHeapSize <= 0 ||
      !Number.isSafeInteger(memory.totalJSHeapSize) || memory.totalJSHeapSize < memory.usedJSHeapSize) {
    return {status:'unavailable',reason:'Browser did not expose a usable JS heap estimate'};
  }
  return {status:'estimated',scope:'browser JS heap',usedBytes:memory.usedJSHeapSize,totalBytes:memory.totalJSHeapSize};
}
