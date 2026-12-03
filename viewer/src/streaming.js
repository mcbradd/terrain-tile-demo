// C06 request scheduling. A ready payload is decoded, not yet a committed surface.
// Surface/resource acceptance belongs to the renderer's atomic commit adapter.
const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const id = value => typeof value === 'string' && value.length > 0;
export class ChunkScheduler {
  constructor({load, dispose, maxInflight = 4, retries = 2}) {
    if (typeof load !== 'function' || typeof dispose !== 'function' ||
        !Number.isInteger(maxInflight) || maxInflight < 1 || maxInflight > 4 ||
        !Number.isInteger(retries) || retries < 0 || retries > 2) throw new Error('Invalid scheduler contract');
    this.load = load; this.dispose = dispose; this.maxInflight = maxInflight; this.retries = retries;
    this.generation = 0; this.active = new Set(); this.queue = []; this.requests = new Map();
    this.context = null; this.closed = false;
  }
  begin({aoiId, contentId}) {
    if (this.closed || !id(aoiId) || !hash(contentId)) throw new Error('Invalid streaming context');
    this.cancel();
    this.generation++;
    this.context = Object.freeze({aoiId, contentId, generation: this.generation});
    return this.context;
  }
  cancel(context = this.context) {
    if (context !== this.context) return;
    this.context = null;
    for (const job of this.queue.splice(0)) this.finish(job, {status: 'canceled'});
    for (const job of this.active) job.controller.abort();
    this.requests.clear();
  }
  request(descriptor, {priority = 0} = {}) {
    const context = this.context;
    if (this.closed || !context || !descriptor || descriptor.aoiId !== context.aoiId ||
        descriptor.contentId !== context.contentId || descriptor.generation !== context.generation ||
        !id(descriptor.chunkId) || !hash(descriptor.sha256) || !Number.isSafeInteger(descriptor.lod) ||
        descriptor.lod < 0 || !Number.isFinite(priority)) throw new Error('Invalid chunk request context');
    // Consumers must resolve bounds against the inventory before requesting.
    if (descriptor.inBounds !== true) return Promise.resolve({status: 'outside_source'});
    const key = JSON.stringify([descriptor.chunkId, descriptor.lod, descriptor.sha256]);
    if (this.requests.has(key)) return this.requests.get(key);
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    const job = {descriptor: Object.freeze({...descriptor}), context, key, priority, resolve,
      promise, attempts: 0, controller: new AbortController()};
    this.requests.set(key, promise); this.queue.push(job);
    this.queue.sort((a, b) => b.priority - a.priority);
    this.pump();
    return promise;
  }
  reprioritize(context, priorities) {
    if (context !== this.context || !context || this.queue.length < 2) return false;
    for (const job of this.queue) {
      const priority = priorities.get(job.descriptor.chunkId);
      if (Number.isFinite(priority)) job.priority = priority;
    }
    this.queue.sort((a, b) => b.priority - a.priority);
    return true;
  }
  finish(job, result) {
    if (this.requests.get(job.key) === job.promise) this.requests.delete(job.key);
    job.resolve({...result, generation: job.context.generation, chunkId: job.descriptor.chunkId,
      attempts: job.attempts});
  }
  current(job) { return !this.closed && job.context === this.context && !job.controller.signal.aborted; }
  pump() {
    while (!this.closed && this.active.size < this.maxInflight && this.queue.length) {
      const job = this.queue.shift(); this.active.add(job); this.run(job);
    }
  }
  async run(job) {
    let result;
    try {
      while (this.current(job)) {
        job.attempts++;
        try {
          const payload = await this.load(job.descriptor, {signal: job.controller.signal,
            attempt: job.attempts});
          if (!this.current(job)) {
            await this.dispose(payload);
            result = {status: 'canceled'};
          } else result = {status: 'ready', payload};
          break;
        } catch (error) {
          if (!this.current(job)) { result = {status: 'canceled'}; break; }
          if (error?.retryable === true && job.attempts <= this.retries) continue;
          result = {status: 'unavailable', reason: String(error?.message ?? error)};
          break;
        }
      }
    } finally {
      this.active.delete(job);
      this.finish(job, result ?? {status: 'canceled'});
      this.pump();
    }
  }
  snapshot() {
    return {generation: this.generation, inflight: this.active.size, queued: this.queue.length,
      closed: this.closed};
  }
  close() {
    this.closed = true;
    this.cancel();
  }
}
