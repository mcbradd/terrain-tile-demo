"""The C03 descriptor fixtures run without Blender, the viewer or another producer."""

import json
from copy import deepcopy
from pathlib import Path

import pytest

from tilepipe import asset_contract, config

VECTOR = json.loads((Path(__file__).parent / "fixtures" / "assets" / "v1" / "contract.json").read_bytes())


@pytest.mark.parametrize("case", VECTOR["cases"], ids=lambda case: case["id"])
def test_descriptor_contract(case):
    record = deepcopy(VECTOR["records"][case["record"]])
    if mutation := case.get("mutation"):
        parent = record
        for component in mutation["path"][:-1]:
            parent = parent[component]
        key = mutation["path"][-1]
        if mutation["op"] == "remove":
            del parent[key]
        else:
            parent[key] = mutation["value"]
    limits = (record, VECTOR["entity_lods"])
    budget = {"max_texture_dim": VECTOR["max_texture_dim"]}
    if case["expected"] == "pass":
        asset_contract.validate_descriptor(*limits, **budget)
    else:
        with pytest.raises(config.UsageError):
            asset_contract.validate_descriptor(*limits, **budget)
    if case["terrain_allowed"]:
        asset_contract.require_scene_asset(*limits, **budget)
    else:
        with pytest.raises(config.UsageError):
            asset_contract.require_scene_asset(*limits, **budget)


def test_full_mip_storage_for_shared_packed_occlusion():
    scene = VECTOR["records"]["textured_scene_v2"]["material"]
    scan = VECTOR["records"]["small_inspection_scan_v2"]["material"]
    # A 64×64 image plus all mips has 5,461 pixels; three unique RGBA8 images.
    assert asset_contract.atlas_residency(scene) == 5461 * 4 * 3
    assert asset_contract.atlas_residency(scan) == asset_contract.atlas_residency(scene)
