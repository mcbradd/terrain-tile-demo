"""Original-export publication uses its existing cap, not an authored revision cap."""
import json
from pathlib import Path
import shutil

import pytest

from tilepipe import tripo_originals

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
    (source / 'exports.json').write_text(json.dumps({'schema': 1, 'exports': [original]}))
    shutil.copyfile(ROOT / 'entity_lods.toml', root / 'entity_lods.toml')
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
    assert [lod['tris_max'] for lod in entry['lods']] == [7000, *caps[1:]]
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
