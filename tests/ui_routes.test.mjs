import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ANZA, BASE, GENERATOR, HELENS, LAPTOP, MOBILE, WORKSTATION, routeFixture } from './fixtures/ui_state.mjs';

test('recognizes the existing scene, catalog and evidence entry paths below the project base', () => {
  const routes = routeFixture();
  for (const entry of ['', 'index.html', BASE.slice(0, -1)]) {
    assert.equal(routes.read(entry).taskRoute, 'scene');
  }
  for (const entry of ['library', 'library/', 'library/index.html']) {
    assert.equal(routes.read(entry).taskRoute, 'assets');
  }
  for (const entry of ['report', 'report/', 'report/index.html', 'report/health.html', 'report/measurements.html']) {
    assert.equal(routes.read(entry).taskRoute, 'evidence');
  }
  for (const [aoi, defaultProfile] of [[ANZA, LAPTOP], [HELENS, WORKSTATION]]) {
    assert.equal(routes.read(`?aoi=${aoi}`).contentProfile, defaultProfile);
    for (const profile of [LAPTOP, WORKSTATION, MOBILE]) {
      assert.deepEqual(routes.read(`library/?aoi=${aoi}&profile=${profile}&item=${GENERATOR}`), {
        taskRoute: 'assets', aoi, contentProfile: profile, selectedItem: { id: GENERATOR, origin: 'public' }, notices: [],
      });
    }
  }
});

test('pins direct report links to the AOI in their path', () => {
  const routes = routeFixture();
  for (const entry of [`report/${HELENS}/`, `report/${HELENS}.html`, `report/${HELENS}/index.html`]) {
    assert.equal(routes.read(entry).aoi, HELENS);
    assert.equal(routes.read(entry).taskRoute, 'evidence');
    const conflicting = routes.read(`${entry}?aoi=${ANZA}&profile=${MOBILE}&item=${GENERATOR}`);
    assert.equal(conflicting.aoi, HELENS);
    assert.equal(conflicting.contentProfile, MOBILE);
    assert.equal(conflicting.selectedItem, null);
    assert.deepEqual(conflicting.notices, ['report-aoi-conflict']);
  }
});

test('round trips only allowlisted Evidence fragments below the project base', () => {
  const routes = routeFixture();
  const perforce = routes.read(`report/?aoi=${HELENS}&profile=${MOBILE}#perforce-workflow`);
  assert.equal(perforce.evidenceSection, 'perforce-workflow');
  assert.equal(routes.historyEntry(perforce).url, `${new URL(BASE).pathname}report/?aoi=${HELENS}&profile=${MOBILE}#perforce-workflow`);
  assert.equal(routes.read('report/#asset-revision-history').evidenceSection, 'asset-revision-history');
  for (const address of ['report/#arbitrary', 'report/#Perforce-workflow', 'library/#perforce-workflow', '#perforce-workflow']) {
    const route = routes.read(address);
    assert.equal(route.evidenceSection, undefined);
    assert.ok(!routes.historyEntry(route).url.includes('#'));
  }
});

test('falls back from unsupported context and invalid or duplicate allowlisted parameters without echoing values', () => {
  const routes = routeFixture();
  const invalid = routes.read(`?aoi=other_place&profile=unknown_budget&item=${GENERATOR}#private`);
  assert.deepEqual(invalid, {
    taskRoute: 'scene', aoi: ANZA, contentProfile: LAPTOP, selectedItem: null,
    notices: ['unsupported-aoi', 'unsupported-profile'],
  });
  const duplicated = routes.read(`?aoi=${HELENS}&aoi=${ANZA}&profile=%3Cbad%3E&item=x&item=y`);
  assert.equal(duplicated.aoi, ANZA);
  assert.equal(duplicated.contentProfile, LAPTOP);
  assert.equal(duplicated.selectedItem, null);
  assert.deepEqual(duplicated.notices, ['invalid-aoi', 'invalid-profile', 'invalid-item']);
  const legacy = routes.read(`?tour=0&probe=1&profile=${MOBILE}&data=private-value#private-data`);
  assert.deepEqual(Object.keys(legacy).sort(), ['aoi', 'contentProfile', 'notices', 'selectedItem', 'taskRoute']);
  assert.equal(legacy.contentProfile, MOBILE);
  assert.equal(legacy.selectedItem, null);
  assert.deepEqual(legacy.notices, []);
});

test('does not consume foreign paths, origins or credentials as project URLs', () => {
  const routes = routeFixture();
  for (const outside of [
    `https://outside.test/terrain-tile-demo/?aoi=${HELENS}`,
    `https://user:secret@example.test/terrain-tile-demo/?aoi=${HELENS}`,
    `/terrain-tile-demo-old/?aoi=${HELENS}`,
    `../?aoi=${HELENS}`,
  ]) {
    assert.equal(routes.read(outside).aoi, ANZA);
    assert.deepEqual(routes.read(outside).notices, ['outside-project']);
  }
  const unknown = routes.read(`commands/?aoi=${HELENS}&item=${GENERATOR}`);
  assert.equal(unknown.taskRoute, 'scene');
  assert.equal(unknown.selectedItem, null);
  assert.deepEqual(unknown.notices, ['unknown-route']);
  assert.deepEqual(routes.read('https://[').notices, ['invalid-route']);
});

test('uses per-place defaults and normalizes a trustworthy base with or without a trailing slash', () => {
  const root = routeFixture({
    baseUrl: 'http://127.0.0.1:8000',
    places: { [ANZA]: { profiles: [LAPTOP], defaultProfile: LAPTOP } },
  });
  assert.equal(root.supportsContext(ANZA, WORKSTATION), false);
  assert.equal(root.supportsContext(HELENS, LAPTOP), false);
  assert.deepEqual(root.read(`report/?aoi=${ANZA}&profile=${MOBILE}`).notices, ['unsupported-profile']);
  assert.deepEqual(root.historyEntry({ aoi: ANZA, contentProfile: LAPTOP, taskRoute: 'assets' }), {
    url: `/library/?aoi=${ANZA}&profile=${LAPTOP}`, historyState: null,
  });
  assert.throws(() => routeFixture({ baseUrl: `${BASE}?mode=test` }), TypeError);
  assert.throws(() => routeFixture({ defaultAoi: 'not_hosted' }), TypeError);
});
