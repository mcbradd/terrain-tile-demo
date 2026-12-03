// One timer query per scheduled frame. Never silently reuse or drop a query.
export const expectedQueryId = frameId => `query-${frameId}`;

export function createQueryCollector(gl, {maxPending = 256} = {}) {
  if (!Number.isInteger(maxPending) || maxPending < 1) throw new Error('Invalid query capacity');
  const ext = gl.getExtension('EXT_disjoint_timer_query_webgl2');
  const records = [], pending = new Map(), ids = new Set();
  let active = null, disposed = false;
  function invalidate(status) {
    let error;
    for (const [q, record] of pending) {
      record.gpuStatus = status;
      try {gl.deleteQuery(q);} catch (caught) {error ??= caught;}
    }
    pending.clear();
    if (error) throw error;
  }
  function poll() {
    if (active) throw new Error('End active query before polling');
    if (gl.isContextLost?.()) {invalidate('context_lost');return;}
    if (ext && gl.getParameter(ext.GPU_DISJOINT_EXT)) {
      invalidate('disjoint');
      return;
    }
    for (const [q, record] of pending) {
      if (!gl.getQueryParameter(q, gl.QUERY_RESULT_AVAILABLE)) continue;
      const nanoseconds = gl.getQueryParameter(q, gl.QUERY_RESULT);
      record.gpuStatus = Number.isFinite(nanoseconds) && nanoseconds >= 0 ? 'valid' : 'invalid_result';
      if (record.gpuStatus === 'valid') record.gpuMs = nanoseconds / 1e6;
      pending.delete(q);
      gl.deleteQuery(q);
    }
  }
  return {
    records,
    begin(frameId) {
      if (disposed || active || typeof frameId !== 'string' || !frameId || ids.has(frameId))
        throw new Error('Invalid or repeated frame');
      poll();
      ids.add(frameId);
      const record = {frameId, queryId:expectedQueryId(frameId), gpuStatus:'pending'};
      records.push(record);
      if (!ext) { record.gpuStatus = 'unsupported'; return record; }
      if (gl.isContextLost?.()) {record.gpuStatus = 'context_lost';return record;}
      if (pending.size >= maxPending) { record.gpuStatus = 'queue_full'; return record; }
      const q = gl.createQuery();
      if (!q) { record.gpuStatus = 'allocation_failed'; return record; }
      pending.set(q, record);
      try {
        gl.beginQuery(ext.TIME_ELAPSED_EXT, q);
        if (!gl.getQuery || gl.getQuery(ext.TIME_ELAPSED_EXT, gl.CURRENT_QUERY) === q) {
          active = q;
          return record;
        }
      } catch (error) {
        record.gpuStatus = 'issue_failed';
        throw error;
      }
      record.gpuStatus = 'issue_failed';
      pending.delete(q);
      gl.deleteQuery(q);
      return record;
    },
    end() {
      if (active) {
        try {gl.endQuery(ext.TIME_ELAPSED_EXT);} finally {active = null;}
      }
    },
    poll,
    get pendingCount() { return pending.size; },
    dispose(status = 'drain_timeout') {
      disposed = true;
      try {this.end();} finally {invalidate(status);}
    },
  };
}
