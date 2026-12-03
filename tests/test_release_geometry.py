"""Fixtures for acceptance of exact published candidate terrain bytes."""

from hashlib import sha256
import json
from pathlib import Path
import shutil
import struct

import numpy as np
import pytest

from tilepipe import config, geo, glb, lod, prep, source_grid
from tilepipe.evidence import build_content_manifest, canonical_bytes
from tilepipe.release_archive import ReleaseError, digest_file
from tilepipe.terrain_refinement import GEOMETRY_VERSION, prepared_surface
from tilepipe.terrain_surface import CHECKER_VERSION, SourceSurface
from tools.release import check_geometry as geometry

ROOT = Path(__file__).resolve().parents[1]
AOI = "anza_borrego_01"
BOUNDS = (0, 0, 10, 10)


def asset(path: Path) -> dict:
    return {"file": path.name, "bytes": path.stat().st_size, "sha256": digest_file(path)}


@pytest.fixture
def chunk(tmp_path):
    path = tmp_path / "test.glb"
    positions = np.array([[0, 0, 0], [10, 0, 0], [0, 0, 10], [10, 0, 10]], dtype="<f4")
    indices = np.array([0, 2, 1, 1, 2, 3], dtype="<u2")
    glb.write_glb(path, positions, indices)
    edges = [(0, 1), (1, 3), (2, 3), (0, 2)]
    record = {**asset(path), "vertices": 4, "surface_vertices": 4, "tris": 2, "tris_surface": 2,
              "edge_counts": [2] * 4, "edge_sha256": [sha256(positions[list(edge)].tobytes()).hexdigest() for edge in edges],
              "e_max_m": 0.0}
    return path, record, SourceSurface(np.zeros((3, 3)), 0, 0, 5)


def test_measure_real_portable_glb_bytes(chunk):
    path, record, source = chunk
    proof = geometry._measure_chunk(path.parent, source, BOUNDS, record)
    assert proof.sha256 == record["sha256"]
    assert proof.residual.max_m == 0
    assert len(proof.residual.source_errors_m) == 9
    assert len(proof.edges) == 4


@pytest.mark.parametrize(("change", "error"), [
    ({"sha256": "1" * 64}, "byte identity"),
    ({"e_max_m": 5}, "residual claim"),
    ({"edge_counts": [1, 2, 2, 2]}, "surface edge profile"),
    ({"file": "data/test.glb"}, "single local filename"),
])
def test_changed_chunk_records_are_rejected(chunk, change, error):
    path, record, source = chunk
    with pytest.raises(ReleaseError, match=error):
        geometry._measure_chunk(path.parent, source, BOUNDS, {**record, **change})


def test_glb_node_translation_is_not_an_overlay_compatible_mesh(chunk):
    path, record, source = chunk
    doc, binary = glb.parse_glb(path.read_bytes())
    doc["nodes"][0]["translation"] = [0, 100, 0]
    text = json.dumps(doc, separators=(",", ":")).encode()
    text += b" " * (-len(text) % 4)
    path.write_bytes(struct.pack("<III", 0x46546C67, 2, 28 + len(text) + len(binary))
                     + struct.pack("<II", len(text), 0x4E4F534A) + text
                     + struct.pack("<II", len(binary), 0x004E4942) + binary)
    with pytest.raises(ReleaseError, match="different geometry"):
        geometry._measure_chunk(path.parent, source, BOUNDS, {**record, **asset(path)})


def test_every_mixed_neighbor_level_is_compared(chunk):
    path, record, source = chunk
    proof = geometry._measure_chunk(path.parent, source, BOUNDS, record)
    flat = proof._replace(edges=(b"same world edge",) * 4)
    chunks = {(cid, k): flat for _, _, cid in lod.chunk_ids() for k in range(lod.LODS)}
    assert geometry._neighbor_pairs(chunks) == (600, [])
    chunks["c0_0", 3] = flat._replace(edges=(flat.edges[0], b"moved east edge", *flat.edges[2:]))
    assert geometry._neighbor_pairs(chunks) == (600, [["c0_0", 3, "c1_0", k] for k in range(lod.LODS)])


@pytest.fixture
def canonical_grid(tmp_path):
    shutil.copy(ROOT / "aois.toml", tmp_path)
    source = tmp_path / "data" / "source" / f"{AOI}_src.json"
    source.parent.mkdir(parents=True)
    shutil.copy(ROOT / "data" / "source" / source.name, source)
    committed = json.loads(source.read_text())
    src = config.build_dir(tmp_path, AOI) / "h_full.npy"
    src.parent.mkdir(parents=True)
    grid = np.full((prep.SIZE, prep.SIZE), 120.0, dtype="<f4")
    np.save(src, grid)
    surface = prepared_surface(grid)
    ref = geo.tile_geometry(config.load_aoi(tmp_path, AOI))
    tile = {"tile_id": AOI, "extent_m": geo.TILE_M, "cells": 1024, "cell_m": prep.CELL,
            "source": {**committed, "product": "USGS test source"},
            "origin": {key: ref[key] for key in ("E0", "N0", "N_top")},
            "crs": {"epsg": ref["epsg"], "vertical_datum": "NAVD88"},
            "table": {"scale": 8000, "exaggeration_default": 1.5},
            "terrain_geometry": {"version": GEOMETRY_VERSION, "checker": CHECKER_VERSION,
                                 "grid_sha256": digest_file(src), "cell_m": surface.cell,
                                 "grid_origin_xz_m": [surface.x0, surface.z0], "diagonal": surface.diagonal}}
    directory = tmp_path / "candidate" / "data" / AOI
    source_grid.publish(tmp_path, AOI, tile, directory)
    return tmp_path, directory, tile


def test_grid_check_binds_portable_source_hash_and_reads_without_change(canonical_grid):
    root, directory, tile = canonical_grid
    before = {path.name: digest_file(path) for path in directory.iterdir()}
    _, grid_sha, descriptor_sha = geometry._source(directory, AOI, tile, root,
                                                   {"grid_sha256": before[source_grid.PAYLOAD]})
    assert (grid_sha, descriptor_sha) == (before[source_grid.PAYLOAD], before[source_grid.DESCRIPTOR])
    assert {path.name: digest_file(path) for path in directory.iterdir()} == before
    with pytest.raises(ReleaseError, match="source identity"):
        geometry._source(directory, AOI, tile, root, {"grid_sha256": "a" * 64})


@pytest.mark.parametrize("change", ["private_tail", "nodata"])
def test_rebinding_invalid_grid_bytes_does_not_make_them_valid(canonical_grid, change):
    root, directory, tile = canonical_grid
    path = directory / source_grid.PAYLOAD
    if change == "private_tail":
        with path.open("ab") as stream:
            stream.write(b"unclaimed appended bytes")
    else:
        grid = np.load(path, allow_pickle=False)
        grid[64, 64] = np.nan
        np.save(path, grid)
    manifest = directory / source_grid.DESCRIPTOR
    descriptor = json.loads(manifest.read_text())
    descriptor.update(asset(path))
    manifest.write_text(json.dumps(descriptor), encoding="utf-8")
    tile["terrain_geometry"]["grid_sha256"] = descriptor["sha256"]
    with pytest.raises(ReleaseError, match="missing terrain or invalid byte storage"):
        geometry._source(directory, AOI, tile, root, None)


def test_static_budget_check_uses_actual_profile_limits():
    profile = config.load_profiles(ROOT)["mobile_ar"]
    caps = profile["budget"]
    rows = geometry._check_caps(caps, {"terrain_tris_max": caps["terrain_tris_max"] + 1,
                                       "frame_tris_max": caps["frame_tris_max"],
                                       "draw_calls_max": caps["draw_calls_max"] + 1})
    assert [row["pass"] for row in rows.values()] == [False, True, False]


def test_frozen_inputs_bind_exact_source_and_runtime_hashes(tmp_path):
    candidate, staged = tmp_path / "runtime", tmp_path / "source"

    def write(root, name, data=b"fixture"):
        path = root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
        return path

    grid_hash = sha256(b"fixture").hexdigest()
    aois = [{"id": aoi, "grid_sha256": grid_hash} for aoi in geometry.AOIS]
    for aoi in geometry.AOIS:
        write(staged, f"data/source/{aoi}_src.json")
        write(staged, f"scene/{aoi}_scene.json")
        for leaf in ("tile.json", "scene.json", source_grid.DESCRIPTOR, source_grid.PAYLOAD):
            write(candidate, f"data/{aoi}/{leaf}")
    for entity in geometry.scene.ENTITIES:
        write(candidate, f"data/entities/{entity}/entity.json")
    for profile in geometry.PROFILES:
        write(staged, f"profiles/{profile}.toml")
    write(staged, "aois.toml")
    write(candidate, "portable-manifest.json", canonical_bytes({"aois": aois}))
    manifest = build_content_manifest(staged, candidate)
    witness = write(candidate, "content-manifest.json", canonical_bytes(manifest))
    write(candidate, "content-manifest.sha256", digest_file(witness).encode())
    assert geometry._frozen_inputs(candidate, staged) == (manifest["content_id"], {row["id"]: row for row in aois})

    write(staged, "profiles/mobile_ar.toml", b"altered profile")
    with pytest.raises(ReleaseError, match="frozen content identity: source/profiles/mobile_ar.toml"):
        geometry._frozen_inputs(candidate, staged)
    write(staged, "profiles/mobile_ar.toml")
    write(candidate, f"data/{AOI}/source-grid.json", b"altered source descriptor")
    with pytest.raises(ReleaseError, match="frozen content identity: runtime/.*/source-grid.json"):
        geometry._frozen_inputs(candidate, staged)
