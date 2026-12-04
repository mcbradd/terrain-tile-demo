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

@pytest.mark.parametrize("mutation", [None, "terrain", "scan_license", "publisher_units", "missing_source"])
def test_scan_reference_preserves_calibration_without_claiming_scan_license(mutation):
    record = deepcopy(VECTOR["records"]["small_inspection_scan_v2"])
    provenance = record["provenance"]
    provenance.update(kind="scan_reference", license="LicenseRef-Tripo-Studio-Output-Terms")
    provenance["source"]["scale"]["basis"] = "documented_calibration"
    if mutation == "terrain":
        record["usage_domain"] = "scene"
        record["display"] = {"mode": "token", "table_size_m": VECTOR["entity_lods"]["token_table_size_m"]}
    elif mutation == "scan_license":
        provenance["license"] = "CC0-1.0"
    elif mutation == "publisher_units":
        provenance["source"]["scale"]["basis"] = "publisher_units"
    elif mutation == "missing_source":
        del provenance["source"]

    limits = VECTOR["entity_lods"]
    max_dim = VECTOR["max_texture_dim"]
    if mutation is None:
        asset_contract.validate_descriptor(record, limits, max_texture_dim=max_dim)
        with pytest.raises(config.UsageError, match="inspection-only"):
            asset_contract.require_scene_asset(record, limits, max_texture_dim=max_dim)
    else:
        with pytest.raises(config.UsageError):
            asset_contract.validate_descriptor(record, limits, max_texture_dim=max_dim)
