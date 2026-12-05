// Local-only C06 replay contract. This module performs no I/O or persistence.
export const REPLAY_VERSION = 1;
export const MAX_REPLAY_BYTES = 1024 * 1024;
export const MAX_REPLAY_EVENTS = 10000;
export const STALE_AFTER_MS = 30000;
export class ReplayError extends Error {
  constructor(field, message) { super(`${field}: ${message}`); this.field = field; }
}
function requireValue(ok, field, message) { if (!ok) throw new ReplayError(field, message); }
function object(value, field, keys) {
  requireValue(value !== null && typeof value === 'object' && !Array.isArray(value), field, 'expected object');
  requireValue(Object.keys(value).every(k => keys.includes(k)), field, 'unknown field');
}
function identifier(value, field) {
  requireValue(typeof value === 'string' && value.length > 0 && value.length <= 128, field, 'expected 1–128 character identifier');
}
export function utcMillis(value, field = 'timestamp') {
  requireValue(typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value), field, 'expected UTC ISO timestamp');
  const time = Date.parse(value);
  const normalized = value.includes('.') ? value : value.replace('Z', '.000Z');
  requireValue(Number.isFinite(time) && new Date(time).toISOString() === normalized, field, 'invalid calendar date');
  return time;
}

export function parseReplay(text, context) {
  object(context, 'context', ['aoiId', 'crs', 'verticalDatum', 'bounds']);
  for (const key of ['aoiId', 'crs', 'verticalDatum']) identifier(context[key], `context.${key}`);
  for (const axis of ['x', 'y', 'z']) {
    const range = context.bounds?.[axis];
    requireValue(Array.isArray(range) && range.length === 2 && Number.isFinite(range[0]) &&
      Number.isFinite(range[1]) && range[0] <= range[1], `context.bounds.${axis}`, 'invalid terrain bounds');
  }
  requireValue(typeof text === 'string', 'file', 'expected JSON text');
  requireValue(new TextEncoder().encode(text).byteLength <= MAX_REPLAY_BYTES, 'file', 'exceeds 1 MiB');
  let doc;
  try { doc = JSON.parse(text); } catch { throw new ReplayError('file', 'invalid JSON'); }
  object(doc, 'replay', ['version', 'aoiId', 'crs', 'verticalDatum', 'units', 'events']);
  requireValue(doc.version === REPLAY_VERSION, 'version', 'unsupported version');
  for (const key of ['aoiId', 'crs', 'verticalDatum']) requireValue(doc[key] === context[key], key, 'does not match current terrain');
  requireValue(doc.units === 'm', 'units', 'positions must use metres');
  requireValue(Array.isArray(doc.events) && doc.events.length <= MAX_REPLAY_EVENTS, 'events', 'expected at most 10000 events');
  const sequences = new Map(); const maxima = new Map(); const events = [];
  for (const [index, row] of doc.events.entries()) {
    const field = `events[${index}]`;
    object(row, field, ['sourceId', 'sequence', 'timestamp', 'entityId', 'payload']);
    identifier(row.sourceId, `${field}.sourceId`); identifier(row.entityId, `${field}.entityId`);
    requireValue(Number.isSafeInteger(row.sequence) && row.sequence >= 0, `${field}.sequence`, 'expected nonnegative safe integer');
    const timeMs = utcMillis(row.timestamp, `${field}.timestamp`);
    object(row.payload, `${field}.payload`, ['x', 'y', 'z', 'label']);
    for (const axis of ['x', 'y', 'z']) {
      const value = row.payload[axis]; const range = context.bounds?.[axis];
      requireValue(Number.isFinite(value) && value >= range[0] && value <= range[1], `${field}.payload.${axis}`, 'outside terrain bounds or nonfinite');
    }
    requireValue(row.payload.label === undefined || (typeof row.payload.label === 'string' && row.payload.label.length <= 256), `${field}.payload.label`, 'label too long or invalid');
    const payload = {...row.payload};
    const signature = JSON.stringify([row.entityId, timeMs, payload.x, payload.y, payload.z, payload.label ?? null]);
    if (!sequences.has(row.sourceId)) sequences.set(row.sourceId, new Map());
    const source = sequences.get(row.sourceId); const prior = source.get(row.sequence);
    if (prior) {
      requireValue(prior.signature === signature, `${field}.sequence`, 'conflicting duplicate');
      continue;
    }
    const late = row.sequence < (maxima.get(row.sourceId) ?? -1);
    maxima.set(row.sourceId, Math.max(row.sequence, maxima.get(row.sourceId) ?? -1));
    const event = Object.freeze({...row, payload: Object.freeze(payload), timeMs, late, origin: 'imported'});
    source.set(row.sequence, {signature, event, field}); events.push(event);
  }
  // Arrival may be late; source sequence still determines chronological order.
  for (const source of sequences.values()) {
    const ordered = [...source.values()].sort((a, b) => a.event.sequence - b.event.sequence);
    for (let i = 1; i < ordered.length; i++) requireValue(ordered[i].event.timeMs >= ordered[i - 1].event.timeMs,
      `${ordered[i].field}.timestamp`, 'timestamp regresses with source sequence');
  }
  return Object.freeze({...doc, events: Object.freeze(events)});
}

export function replaceReplay(previous, text, context) {
  try { return {dataset: parseReplay(text, context), error: null}; }
  catch (error) { if (!(error instanceof ReplayError)) throw error;
    return {dataset: previous, error: {field: error.field, message: error.message}}; }
}

export function replayAt(dataset, timeMs) {
  requireValue(Number.isFinite(timeMs), 'clock', 'expected finite simulated time');
  const sources = new Map();
  for (const event of dataset.events) {
    if (event.timeMs > timeMs) continue;
    if (!sources.has(event.sourceId)) sources.set(event.sourceId, new Map());
    const entities = sources.get(event.sourceId); const current = entities.get(event.entityId);
    if (!current || event.sequence > current.sequence) entities.set(event.entityId, event);
  }
  return [...sources.values()].flatMap(entities => [...entities.values()].map(event => ({...event,
    freshness: timeMs - event.timeMs > STALE_AFTER_MS ? 'stale' : 'current', ageMs: timeMs - event.timeMs})));
}

export function advanceReplayClock(clock, elapsedMs) {
  requireValue(Number.isFinite(elapsedMs) && elapsedMs >= 0, 'elapsedMs', 'expected nonnegative duration');
  requireValue(Number.isFinite(clock.timeMs) && Number.isFinite(clock.speed) && clock.speed > 0 && typeof clock.playing === 'boolean', 'clock', 'invalid clock');
  const timeMs = clock.timeMs + (clock.playing ? elapsedMs * clock.speed : 0);
  requireValue(Number.isFinite(timeMs), 'clock', 'time overflow');
  return {...clock, timeMs};
}

// Presentation only: retained event identity and freshness always describe the actual fix.
export function replayPosition(dataset, event, timeMs, interpolate = false) {
  if (!event) return null;
  if (!interpolate) return event.payload;
  const next = dataset.events.filter(row => row.sourceId === event.sourceId && row.entityId === event.entityId &&
    row.timeMs > timeMs).sort((a,b) => a.timeMs - b.timeMs)[0];
  if (!next) return event.payload;
  const fraction = Math.max(0, Math.min(1, (timeMs - event.timeMs) / (next.timeMs - event.timeMs)));
  return Object.fromEntries(['x','y','z'].map(axis => [axis,
    event.payload[axis] + (next.payload[axis] - event.payload[axis]) * fraction]));
}
