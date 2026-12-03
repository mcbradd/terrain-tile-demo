"""Versioned terrain descriptors must not silently fall back to regular counts."""
from copy import deepcopy

import numpy as np
import pytest

from tilepipe import config, manifest
from test_schema import tile_example

GEOMETRY = {'version': 'edge-constrained-delaunay-v1', 'checker': 'triangle-overlay-v1',
            'grid_sha256': 'a' * 64, 'cell_m': 10, 'grid_origin_xz_m': [-635, -635], 'diagonal': 'ne-sw'}
METRICS = {'vertices': 12, 'surface_vertices': 8, 'tris_surface': 6, 'tris_skirt': 4, 'tris': 10,
           'edge_counts': [2, 2, 2, 2], 'edge_sha256': ['b' * 64] * 4}


def test_modern_schema_requires_complete_edge_contract_and_registration():
    doc = tile_example()
    doc['terrain_geometry'] = GEOMETRY
    assert config.schema_errors(doc, 'tile')
    for chunk in doc['chunks']:
        for lod in chunk['lods']:
            lod.update({**METRICS, 'skirt_depth_m': 0})
    assert not config.schema_errors(doc, 'tile')
    for mutation in ['omit_geometry', 'omit_edges', 'wrong_diagonal']:
        bad = deepcopy(doc)
        if mutation == 'omit_geometry': del bad['terrain_geometry']
        elif mutation == 'omit_edges': del bad['chunks'][0]['lods'][0]['edge_sha256']
        else: bad['terrain_geometry']['diagonal'] = 'nw-se'
        assert config.schema_errors(bad, 'tile'), mutation


def test_manifest_uses_actual_adaptive_metrics(tmp_path, monkeypatch):
    monkeypatch.setattr(manifest, 'chunk_ids', lambda: [(0, 0, 'c0_0')])
    monkeypatch.setattr(manifest.glb, 'read_mesh', lambda _: (np.array([[0, 0, 0], [1, 1, 1]]), None))
    stats = {'geometry': GEOMETRY, 'skirt_depth_m': [0] * 5,
             'chunks': {'c0_0': {'lods': [METRICS] * 5, 'e_max_m': [1] * 5, 'e_rms_m': [.1] * 5}}}
    for k in range(5): (tmp_path / f'terrain_c0_0_lod{k}.glb').write_bytes(b'synthetic')
    output = manifest._chunks(tmp_path, stats)
    for lod in output[0]['lods']:
        assert all(lod[key] == value for key, value in METRICS.items())
    bad = deepcopy(stats); bad['geometry']['version'] = 'unknown'
    with pytest.raises(config.UsageError): manifest._chunks(tmp_path, bad)
