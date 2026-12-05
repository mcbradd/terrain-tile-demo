"""Original-export publication uses its existing cap, not an authored revision cap."""
import json
from pathlib import Path
import shutil

import pytest

from test_schema import tile_example
from tilepipe import config, tripo_originals

ROOT = Path(__file__).resolve().parents[1]
ASSET = 'ent_generator_portable_a'


@pytest.fixture
def publication(tmp_path):
    root, site = tmp_path / 'source', tmp_path / 'site'
    authored = root / 'assets/entities' / ASSET / 'export'
    shutil.copytree(ROOT / 'assets/entities' / ASSET / 'export', authored)
    original = next(row for row in json.loads((ROOT / 'assets/tripo/exports.json').read_bytes())['exports']
                    if row['id'] == ASSET)
    source = root / 'assets/tripo'
    source.mkdir(parents=True)
    shutil.copyfile(ROOT / 'assets/tripo' / original['file'], source / original['file'])
    for derived in original.get('derived_lods', []):
        target = root / derived['file']
        if not target.exists():
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(ROOT / derived['file'], target)
    (source / 'exports.json').write_text(json.dumps({'schema': 1, 'exports': [original]}))
    shutil.copyfile(ROOT / 'entity_lods.toml', root / 'entity_lods.toml')
    shutil.copytree(ROOT / 'profiles', root / 'profiles')
    target = site / 'data/entities' / ASSET
    shutil.copytree(authored, target)
    descriptor = json.loads((target / 'entity.json').read_bytes())
    caps = [584, 542, 500]
    lods = [{'n': lod['n'], 'file': f"{ASSET}/{lod['file']}", 'tris': lod['tris'],
             'sha256': lod['sha256'], 'tris_max': caps[lod['n']],
             'error_m': 0, 'error_px': 0, 'error_px_max': 1} for lod in descriptor['lods']]
    entry = {'id': ASSET, 'name': 'Generator', 'class': 'generator', 'version': descriptor['revision'],
             'entity_json': f'{ASSET}/entity.json', 'thumbnail': None, 'lods': lods}
    (target.parent / 'library.json').write_text(json.dumps({'entities': [entry]}))
    row = {'id': ASSET, 'current': True, 'revision': descriptor['revision'],
           'descriptor': {}, 'thumbnail': {}}
    (target.parent / 'revisions.json').write_text(json.dumps({'assets': [row]}))
    return root, site, original, caps


def test_original_cap_propagates_without_changing_bytes_or_native_scope(publication):
    root, site, original, caps = publication
    tripo_originals.publish(root, site)
    entities = site / 'data/entities'
    entry = json.loads((entities / 'library.json').read_bytes())['entities'][0]
    row = json.loads((entities / 'revisions.json').read_bytes())['assets'][0]
    assert entry['lods'][0]['tris'] > caps[0]
    midpoint = int(original['derived_lods'][0]['midpoint_target'])
    assert [lod['tris_max'] for lod in entry['lods']] == [7000, midpoint, caps[2]]
    descriptor = json.loads((entities / ASSET / 'entity.json').read_bytes())
    assert descriptor['lods'][1]['fit_to_bounds'] is True
    assert descriptor['lods'][1]['placement'] == original['placement']
    assert 'original_export' not in descriptor['lods'][1]
    assert entry['lods'][1]['tris'] == midpoint
    assert entry['version'] >= original['publication_revision']
    assert row['lods'] == entry['lods']
    assert entry['gates'] == {'source': 'SKIP', 'deliverable': 'SKIP'}
    assert row['validation'] == {'status': 'unavailable'}
    assert '4,491 / 7,000' in (site / 'library/catalog.html').read_text()
    for lod in entry['lods']:
        expected = original['sha256'] if lod['n'] == 0 else original['derived_lods'][lod['n'] - 1]['sha256']
        assert lod['sha256'] == expected
        assert tripo_originals.digest((entities / lod['file']).read_bytes()) == expected


def test_original_above_configured_ceiling_is_rejected(publication, monkeypatch):
    root, site, _, _ = publication
    monkeypatch.setattr(tripo_originals.config, 'load_entity_lods', lambda _: {'lod': [{'tris_max': 4000}]})
    with pytest.raises(AssertionError):
        tripo_originals.publish(root, site)


@pytest.mark.parametrize("midpoint_profile", ["integrated_laptop", "renamed_gpu"])
def test_midpoint_payload_and_texture_residency_follow_selected_lod(publication, midpoint_profile):
    root, site, _, _ = publication
    target = site / 'data/entities' / ASSET
    if midpoint_profile != 'integrated_laptop':
        previous = root / 'profiles' / 'integrated_laptop.toml'
        renamed = previous.rename(previous.with_name(f'{midpoint_profile}.toml'))
        renamed.write_text(renamed.read_text().replace('name = "integrated_laptop"', f'name = "{midpoint_profile}"'))
    tile = tile_example()
    template = tile['profiles']['workstation']
    tile['profiles'] = {
        'workstation': dict(template, entity_lod=0),
        midpoint_profile: dict(template, entity_lod=1),
        'mobile_ar': dict(template, entity_lod=2),
    }
    tile['entities'] = [ASSET]
    tile_path = site / 'data' / tile['tile_id'] / 'tile.json'
    tile_path.parent.mkdir(parents=True)
    for row in tile['textures'] + template['batches']:
        (tile_path.parent / row['file']).write_bytes(b'\0' * row['bytes'])
    (tile_path.parent / 'scene.json').write_bytes(b'{}')
    config.write_json(tile_path, tile)

    tripo_originals.publish(root, site)
    original_path = target / 'entity.json'
    original = json.loads(original_path.read_bytes())
    published = json.loads(tile_path.read_bytes())
    terrain = sum(row['bytes'] for row in tile['textures'])
    nominal_wire = terrain + sum(row['bytes'] for row in template['batches']) + 2 + tile_path.stat().st_size
    for profile, descriptor in published['profiles'].items():
        n = descriptor['entity_lod']
        entity_path = original_path
        lod = original['lods'][n]
        if profile == midpoint_profile:
            override = descriptor['scene_entity_descriptors'][ASSET]
            entity_path = target / override['file']
            alias = json.loads(entity_path.read_bytes())['lods'][n]
            assert override['source_sha256'] == lod['sha256']
            assert override['bytes'] == entity_path.stat().st_size
            assert override['sha256'] == tripo_originals.digest(entity_path.read_bytes())
            assert alias['file'] != lod['file'] and alias['sha256'] != lod['sha256']
            assert alias['tris'] == lod['tris'] and alias['placement'] == lod['placement']
            assert alias['material']['atlas']['width'] == 1024
            lod = alias
        else:
            assert 'scene_entity_descriptors' not in descriptor
        assert descriptor['texture_bytes'] == terrain + lod['texture_bytes']
        assert descriptor['web_payload_bytes'] == nominal_wire + entity_path.stat().st_size + lod['bytes']
        assert lod['sha256'] == tripo_originals.digest((target / lod['file']).read_bytes())

    catalog = json.loads((target.parent / 'library.json').read_bytes())['entities'][0]
    assert catalog['lods'][1]['file'] == f"{ASSET}/{original['lods'][1]['file']}"
    assert catalog['lods'][1]['sha256'] == original['lods'][1]['sha256']
    assert config.schema_errors(published, "tile") == []
