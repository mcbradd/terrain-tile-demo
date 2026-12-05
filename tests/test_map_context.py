"""Offline stage and manifest contracts for optional imagery and travel."""
import json
import shutil
from pathlib import Path

import jsonschema
import pytest

from tilepipe import config, geo, hashing, map_context, offline, site
from tilepipe.validate.registry import Context
from tilepipe.validate.rules_map import map01, map02

ROOT = Path(__file__).resolve().parents[1]
AOI = "anza_borrego_01"


@pytest.fixture(scope="module")
def staged(tmp_path_factory):
    root = tmp_path_factory.mktemp("map-context")
    shutil.copy2(ROOT / "aois.toml", root)
    frame = geo.tile_geometry(config.load_aoi(root, AOI))
    config.write_json(config.build_dir(root, AOI) / "geo.json", frame)
    for path in map_context.source_paths(ROOT, AOI).values():
        for source in (path, path.with_suffix(".provenance.json")):
            target = root / source.relative_to(ROOT)
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(source, target)
    with offline.offline():
        map_context.run(root, AOI)
    block = json.loads((config.build_dir(root, AOI) / "map_context.json").read_bytes())
    dist = config.dist_dir(root, AOI)
    tile = {
        "origin": frame, "crs": {"epsg": frame["epsg"]}, "cells": 1024,
        "map_context": block, "textures": [], "profiles": {"mobile_ar": {
            "batches": [], "texture_bytes": 8_000_000, "terrain_tex_samples": 2, "web_payload_bytes": 10_000_000,
            "entity_lod": 0, "terrain_tris": 1, "terrain_draws": 1,
        }},
    }
    config.write_json(dist / "tile.json", tile)
    config.write_json(dist / "scene.json", {"instances": []})
    config.write_json(root / "scene" / f"{AOI}_scene.json", {"instances": []})
    return root, block


def test_map_context_schema_accepts_both_assets_and_rejects_unsafe_paths(staged):
    _, block = staged
    schema = config.load_schema("tile")
    validator = jsonschema.Draft202012Validator({"$ref": "#/$defs/map_context", "$defs": schema["$defs"]})
    assert validator.is_valid(block)
    assert "map_context" not in schema["required"]
    assert not validator.is_valid({**block, "imagery": {**block["imagery"], "url": "../elsewhere.jpg"}})
    assert not validator.is_valid({**block, "travel": {**block["travel"], "counts": {"road": 0}}})
    assert not validator.is_valid({**block, "schemaVersion": 2})


def test_rule_MAP_01_pass(staged):
    root, block = staged
    assert map01(Context(root=root, aoi=AOI), "tile").status == "PASS"
    assert map_context.check_outputs(config.dist_dir(root, AOI), block) == ["imagery.jpg", "travel.json"]


@pytest.fixture
def sandbox(staged, tmp_path):
    root, block = staged
    for path in ("build", "dist", "data"):
        shutil.copytree(root / path, tmp_path / path)
    shutil.copy2(root / "aois.toml", tmp_path)
    return tmp_path, block


@pytest.mark.parametrize("breakage", ["output removed", "output tampered", "source removed", "source tampered"])
def test_rule_MAP_01_fail(sandbox, breakage):
    root, _ = sandbox
    path = (config.dist_dir(root, AOI) / "travel.json" if breakage.startswith("output")
            else map_context.source_paths(root, AOI)["travel"])
    if breakage.endswith("removed"):
        path.unlink()
    else:
        payload = path.read_bytes()
        path.write_bytes(payload[:-1] + b" ")
    verdict = map01(Context(root=root, aoi=AOI), "tile")
    assert verdict.status == "FAIL", verdict
    if breakage.startswith("output"):
        with pytest.raises(config.RuleFailure, match="[Dd]eclared map artifact"):
            site._complete(config.dist_dir(root, AOI))
    else:
        with offline.offline(), pytest.raises(config.RuleFailure, match="[Pp]inned map"):
            map_context.run(root, AOI)


def test_map_files_are_staged_and_inventoried(staged):
    root, block = staged
    dist = config.dist_dir(root, AOI)
    assert site._complete(dist) == ["tile.json", "scene.json", *map_context.FILES.values()]
    hashing.write_outputs_sha256(dist)
    inventory = (dist / hashing.NAME).read_text(encoding="utf-8")
    for kind, name in map_context.FILES.items():
        assert f"{block[kind]['sha256']}  {name}\n" in inventory


def test_map_stage_is_deterministic_and_clears_stale_outputs(sandbox):
    root, block = sandbox
    dist = config.dist_dir(root, AOI)
    with offline.offline():
        map_context.run(root, AOI)
        assert map_context.check_outputs(dist, block) == list(map_context.FILES.values())
        metadata = config.build_dir(root, AOI) / "map_context.json"
        assert json.loads(metadata.read_bytes()) == block
        shutil.rmtree(root / "data" / "source")
        map_context.run(root, AOI)
    assert not metadata.exists()
    assert all(not (dist / file).exists() for file in map_context.FILES.values())
    tile = json.loads((dist / "tile.json").read_bytes())
    del tile["map_context"]
    config.write_json(dist / "tile.json", tile)
    assert site._complete(dist) == ["tile.json", "scene.json"]
    assert map01(Context(root=root, aoi=AOI), "tile").status == "SKIP"


def test_rule_MAP_02_pass(staged):
    root, _ = staged
    ctx = Context(root=root, aoi=AOI, profiles=config.load_profiles(ROOT))
    assert map02(ctx, "profile:mobile_ar").status == "PASS"


@pytest.mark.parametrize(("limit", "value", "unit"), [
    ("web_payload_bytes_max", 10_000_000, "combined web payload bytes"),
    ("texture_bytes_max", 16_000_000, "combined terrain texture bytes"),
    ("terrain_tex_samples_max", 3, "combined terrain texture samples"),
    ("max_texture_dim", 512, "largest map texture dimension"),
])
def test_rule_MAP_02_fail(staged, limit, value, unit):
    root, _ = staged
    profiles = config.load_profiles(ROOT)
    profiles["mobile_ar"]["budget"][limit] = value
    verdict = map02(Context(root=root, aoi=AOI, profiles=profiles), "profile:mobile_ar")
    assert verdict.status == "FAIL" and verdict.unit == unit
