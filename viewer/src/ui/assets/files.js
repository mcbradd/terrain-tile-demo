export function assetDisplayName(id,title) {
  return typeof title === 'string' && title.length > 0 && title !== id ? title :
    id.replace(/^ent_/, '').replace(/_a$/, '').replaceAll('_', ' ').replace(/^./, first => first.toUpperCase());
}

/** Asset references are immutable same-origin paths relative to a caller-owned directory. */
export function assetUrl(base, path) {
  if (typeof path !== 'string' || !path.split('/').every(part => /^[A-Za-z0-9_.-]+$/.test(part) && part !== '.' && part !== '..')) {
    throw new Error('Invalid asset path');
  }
  const directory = new URL(base);
  if (!['http:', 'https:'].includes(directory.protocol) || !directory.pathname.endsWith('/') ||
      directory.username || directory.password || directory.search || directory.hash) {
    throw new Error('Expected an asset directory URL');
  }
  return new URL(path, directory);
}

export async function fetchAsset(url, {signal, expectedDigest, maxBytes = 8 * 1024 * 1024} = {}) {
  const response = await fetch(url, {signal, mode: 'same-origin', redirect: 'error'});
  if (!response.ok || Number(response.headers.get('content-length')) > maxBytes) throw new Error('Asset download unavailable');
  const reader = response.body?.getReader();
  if (!reader) throw new Error('Asset download was empty');
  let byteCount = 0;
  const chunks = [];
  try {
    while (true) {
      const {done, value} = await reader.read();
      if (done) break;
      byteCount += value.byteLength;
      if (byteCount > maxBytes) {
        await reader.cancel();
        throw new Error('Asset download exceeds its byte limit');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(byteCount);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  if (expectedDigest) {
    const digest = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))]
      .map(byte => byte.toString(16).padStart(2, '0')).join('');
    if (digest !== expectedDigest) throw new Error('Asset contents differ from the published record');
  }
  return bytes;
}

export function parseAssetJson(bytes) {
  return JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(bytes));
}
