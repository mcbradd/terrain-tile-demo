// Independent Node check for the canonical JSON and digest interchange vector.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const fixture = JSON.parse(readFileSync(new URL('./v1/contract.json', import.meta.url), 'utf8'));
const sha256 = text => createHash('sha256').update(text, 'utf8').digest('hex');

function canonical(value) {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
}

function sortedInventory(trees, policy) {
  const files = [];
  for (const scope of Object.keys(trees).sort()) {
    for (const path of Object.keys(trees[scope]).sort()) {
      if (!(path in policy[scope])) {
        files.push({scope, path, sha256: sha256(trees[scope][path])});
      }
    }
  }
  return files;
}

const {source, runtime, policy, content, release, detached_content: detached} = fixture;
assert.deepEqual(content.files, sortedInventory({source, runtime}, policy));
assert.equal(canonical(content) + '\n', detached);
assert.deepEqual(release.files, sortedInventory(
  {publication: {...runtime, 'content-manifest.json': detached}}, {publication: {}},
));
for (const manifest of [content, release]) {
  const {schema, kind, files} = manifest;
  assert.equal(sha256(canonical({schema, kind, files})), manifest[kind + '_id']);
}
for (const {observation_id, record} of fixture.observations) {
  assert.equal(sha256(canonical({kind: 'observation', record})), observation_id);
  for (const {path, sha256: digest} of [...record.artifacts, ...record.raw_samples]) {
    assert.equal(sha256(runtime[path]), digest);
  }
}
console.log(`C01 v${fixture.fixture_version}: two manifests and ${fixture.observations.length} observations agree`);
