"""Regenerate metadata vectors for C03 without Blender, a catalog, or Unity."""

import hashlib
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / "src"))
from tilepipe import asset_contract, config


def digest(text: str) -> str:
    return hashlib.sha256(text.encode()).hexdigest()


def descriptor(schema: int, asset_id: str, bounds: list[float]) -> dict:
    record = {
        "schema": schema, "id": asset_id, "class": asset_id.split("_")[1],
        "display": {"mode": "token", "table_size_m": 0.025}, "units": "m",
        "up": "+Y", "front": "+Z", "origin": "ground footprint center",
        "bbox_m": {"min": [-bounds[0] / 2, 0, -bounds[2] / 2],
                   "max": [bounds[0] / 2, bounds[1], bounds[2] / 2]},
        "base_color_srgb": "#A4AF9A", "source_blend_sha256": digest(asset_id),
        "lods": [
            {"n": n, "file": f"{asset_id}_LOD{n}.glb", "tris": triangles, "vertices": vertices,
             "primitives": 1, "materials": 1, "texture_bytes": 0, "bytes": 512,
             "sha256": digest(f"{asset_id}/{n}")}
            for n, (triangles, vertices) in enumerate([(7000, 3600), (1500, 800), (400, 220)])
        ],
    }
    if schema == 1:
        del record["units"]
        return record
    record.update(
        revision=2, usage_domain="scene",
        material={
            "model": "gltf_metallic_roughness",
            "atlas": {"width": 64, "height": 64, "uv_set": 0},
            "sampler": {"mag": 9729, "min": 9987, "wrap_s": 10497, "wrap_t": 10497},
            "maps": {
                name: {"sha256": digest(name), "mime": "image/png", "color_space": space, "channels": channels}
                for name, space, channels in [
                    ("base_color", "srgb", "rgba"), ("normal", "linear", "rgb_tangent_xyz"),
                    ("metallic_roughness", "linear", "g_roughness_b_metallic"),
                ]
            },
        },
        provenance={"kind": "authored", "creator": "C03 fixture author", "license": "MIT"},
        brief={"file": "brief.md", "sha256": digest("fixture brief")},
        preview={"file": f"{asset_id}_thumb.png", "sha256": digest("fixture preview")},
    )
    for lod in record["lods"]:
        lod["texture_bytes"] = asset_contract.atlas_residency(record["material"])
    return record


def fixture() -> dict:
    legacy = descriptor(1, "ent_generator_fixture_a", [0.72, 0.86, 0.9])
    scene = descriptor(2, "ent_generator_fixture_a", [0.72, 0.86, 0.9])
    scan = descriptor(2, "ent_scan_fixture_a", [0.086, 0.087, 0.118])
    scan["usage_domain"] = "inspection_only"
    scan["display"] = {"mode": "inspection"}
    scan["provenance"] = {
        "kind": "processed_scan", "creator": "C03 fixture publisher", "license": "CC0-1.0",
        "processor": "C03 fixture processor", "source": {
            "asset_id": "fixture_scan", "technique": "3d_photogrammetry",
            "source_url": "https://example.invalid/scan",
            "license_url": "https://example.invalid/license",
            "archive": "fixture_scan.zip", "bytes": 400, "sha256": digest("scan archive"),
            "scale": {"basis": "documented_calibration", "audit": "Fixture scale audit.",
                      "min_largest_m": 0.115, "max_largest_m": 0.122},
        },
    }
    material = scan["material"]["maps"]
    material["occlusion"] = {**material["metallic_roughness"], "channels": "r_occlusion"}

    records = {"legacy_untextured_v1": legacy, "textured_scene_v2": scene, "small_inspection_scan_v2": scan}
    cases = [
        {"id": "legacy_scene", "record": "legacy_untextured_v1", "expected": "pass", "terrain_allowed": True},
        {"id": "pbr_at_lod_limits", "record": "textured_scene_v2", "expected": "pass", "terrain_allowed": True},
        {"id": "scan_at_true_small_size", "record": "small_inspection_scan_v2", "expected": "pass", "terrain_allowed": False},
    ]
    edits = [
        ("missing_normal", "textured_scene_v2", ["material", "maps", "normal"], None, True),
        ("wrong_roughness_channel", "textured_scene_v2", ["material", "maps", "metallic_roughness", "channels"],
         "r_metallic_g_roughness", False),
        ("wrong_base_color_space", "textured_scene_v2", ["material", "maps", "base_color", "color_space"],
         "linear", False),
        ("wrong_units", "textured_scene_v2", ["units"], "cm", False),
        ("lod_two_over_by_one", "textured_scene_v2", ["lods", 2, "tris"], 401, False),
        ("wrong_lod_file", "textured_scene_v2", ["lods", 2, "file"], "ent_generator_fixture_a_LOD1.glb", False),
        ("excessive_texture", "textured_scene_v2", ["material", "atlas", "width"], 2049, False),
        ("false_texture_bytes", "textured_scene_v2", ["lods", 2, "texture_bytes"], 4, False),
        ("no_scan_credit", "small_inspection_scan_v2", ["provenance", "creator"], None, True),
        ("wrong_scan_scale", "small_inspection_scan_v2", ["provenance", "source", "scale", "min_largest_m"], 0.120, False),
        ("oversized_archive", "small_inspection_scan_v2", ["provenance", "source", "bytes"], 104857601, False),
        ("scene_under_ent06", "textured_scene_v2", ["bbox_m"], scan["bbox_m"], False),
        ("unknown_schema", "textured_scene_v2", ["schema"], 99, False),
        ("textures_in_legacy", "legacy_untextured_v1", ["lods", 0, "texture_bytes"], 4, False),
    ]
    for case_id, original, path, value, remove in edits:
        mutation = {"path": path, "op": "remove"} if remove else {"path": path, "op": "replace", "value": value}
        cases.append({"id": case_id, "record": original, "expected": "fail", "terrain_allowed": False,
                      "mutation": mutation})

    entity_lods = config.load_entity_lods(ROOT)
    max_texture_dim = min(profile["budget"]["max_texture_dim"] for profile in config.load_profiles(ROOT).values())
    return {"fixture_version": 1, "entity_lods": {"lod": entity_lods["lod"],
                                                   "token_table_size_m": entity_lods["token_table_size_m"]},
            "max_texture_dim": max_texture_dim, "cases": cases, "records": records}


if __name__ == "__main__":
    path = Path(__file__).with_name("v1") / "contract.json"
    path.parent.mkdir(exist_ok=True)
    path.write_text(json.dumps(fixture(), indent=2) + "\n", encoding="utf-8", newline="\n")
