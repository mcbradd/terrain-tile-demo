// One timer query per scheduled frame. Never silently reuse or drop a query.
export function createQueryCollector(gl, {maxPending = 256} = {}) {
  if (!Number.isInteger(maxPending) || maxPending < 1) throw new Error('Invalid query capacity');
  const ext = gl.getExtension('EXT_disjoint_timer_query_webgl2');
  const records = [], pending = new Map(), ids = new Set();
  let active = null, disposed = false;
  function invalidate(status) {
    for (const [q, record] of pending) {
      record.gpuStatus = status;
      gl.deleteQuery(q);
    }
    pending.clear();
  }
  function poll() {
    if (active) throw new Error('End active query before polling');
    if (ext && gl.getParameter(ext.GPU_DISJOINT_EXT)) {
      invalidate('disjoint');
      return;
    }
    for (const [q, record] of pending) {
      if (!gl.getQueryParameter(q, gl.QUERY_RESULT_AVAILABLE)) continue;
      const value = gl.getQueryParameter(q, gl.QUERY_RESULT) / 1e6;
      record.gpuStatus = Number.isFinite(value) && value >= 0 ? 'valid' : 'invalid_result';
      if (record.gpuStatus === 'valid') record.gpuMs = value;
      gl.deleteQuery(q);
      pending.delete(q);
    }
  }
  return {
    records,
    begin(frameId) {
      if (disposed || active || typeof frameId !== 'string' || !frameId || ids.has(frameId))
        throw new Error('Invalid or repeated frame');
      poll();
      ids.add(frameId);
      const record = {frameId, queryId:`query-${records.length}`, gpuStatus:'pending'};
      records.push(record);
      if (!ext) { record.gpuStatus = 'unsupported'; return record; }
      if (pending.size >= maxPending) { record.gpuStatus = 'queue_full'; return record; }
      const q = gl.createQuery();
      if (!q) { record.gpuStatus = 'allocation_failed'; return record; }
      gl.beginQuery(ext.TIME_ELAPSED_EXT, q);
      pending.set(q, record);
      active = q;
      return record;
    },
    end() {
      if (active) { gl.endQuery(ext.TIME_ELAPSED_EXT); active = null; }
    },
    poll,
    get pendingCount() { return pending.size; },
    dispose() {
      this.end();
      invalidate('drain_timeout');
      disposed = true;
    },
  };
}
