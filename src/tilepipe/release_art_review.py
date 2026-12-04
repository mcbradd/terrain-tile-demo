"""Admit attributed technical-art review independently of geometry and privacy checks."""

from collections import defaultdict
from math import isfinite

from tilepipe.evidence_index import AOIS, PROFILES
from tilepipe.public_asset_evidence import HERO, SCAN
from tilepipe.release_archive import digest_file, require_digest
from tilepipe.release_gate_evidence import artifact, document, native_record, require, source_is_valid
from tilepipe.release_images import IMAGE_PATH, validate_image

ART_REVIEW = "evidence/samples/art-review.json"
RUBRIC = frozenset({"terrain-form", "contour-hierarchy", "cut-walls", "seams", "foreground-overlays",
                    "entity-silhouette-heading-scale", "material-channels", "annotation-readability"})
_ANGLES = {"overview", "close", "top", "side"}
_MODES = {"opaque-terrain", "opaque-class", "optical-additive-preview"}
_LAYERS = {"contours", "grid", "entities", "scatter", "streams", "state"}


def _image(root, item, refs):
    path, digest = item.get("path"), require_digest(item.get("sha256"))
    require(isinstance(path, str) and IMAGE_PATH.fullmatch(path) and refs.get(path) == digest,
            "art review cites an undeclared or changed image")
    validate_image(artifact(root, path, digest))
    return path


def _camera(value):
    return isinstance(value, dict) and all(
        isinstance(value.get(key), list) and len(value[key]) == 3
        and all(type(item) in (int, float) and isfinite(item) for item in value[key]) for key in ("eye", "target")
    ) and value["eye"] != value["target"]


def _terrain_review(candidate, scenes, refs):
    expected = {(aoi, profile) for aoi in AOIS for profile in PROFILES}
    require(isinstance(scenes, list) and len(scenes) == len(expected)
            and {(item["aoi"], item["profile"]) for item in scenes} == expected,
            "art review does not cover both AOIs and all three profiles")
    coverage = defaultdict(lambda: defaultdict(set))
    image_paths = set()
    for item in scenes:
        aoi = item["aoi"]
        tile_path = f"data/{aoi}/tile.json"
        tile = document(candidate, tile_path, require_digest(item.get("tile_sha256")))
        require(tile["tile_id"] == aoi and item["profile"] in tile["profiles"]
                and require_digest(item.get("grid_sha256")) == tile["terrain_geometry"]["grid_sha256"],
                "art review terrain does not identify its frozen source and profile")
        image_paths.add(_image(candidate, item, refs))
        require(isinstance(item.get("views"), list) and 1 <= len(item["views"]) <= 12,
                "reviewed terrain sheet lacks a bounded view inventory")
        for view in item["views"]:
            mode = view.get("mode")
            require(mode in _MODES and view.get("angle") in _ANGLES and _camera(view.get("camera"))
                    and view.get("backdrop") in {"neutral", "bright", "high-detail", "high-contrast"}
                    and isinstance(view.get("layers"), list) and set(view["layers"]) <= _LAYERS,
                    "terrain review view has an unsupported recipe, camera or display scope")
            recipe = "additive" if mode == "optical-additive-preview" else "opaque"
            artifact(candidate, f"look/{recipe}.json", require_digest(view.get("look_sha256")))
            coverage[aoi]["modes"].add(mode)
            coverage[aoi]["angles"].add(view["angle"])
            coverage[aoi]["layers"].update(view["layers"])
            coverage[aoi]["backdrops"].add(view["backdrop"])
    require(len(image_paths) == len(expected) and len({refs[path] for path in image_paths}) == len(expected),
            "different terrain review contexts reuse the same captured sheet")
    for observed in coverage.values():
        require(observed["modes"] == _MODES and observed["angles"] == _ANGLES and "bright" in observed["backdrops"]
                and {"high-detail", "high-contrast"}.intersection(observed["backdrops"])
                and {"contours", "entities", "scatter", "streams"} <= observed["layers"],
                "art review misses a terrain look, view angle, overlay or simulated backdrop")
    return image_paths


def _studio_review(candidate, rows, refs):
    require(isinstance(rows, list) and len(rows) == 2 and {row["asset"] for row in rows} == {HERO, SCAN},
            "review lacks distinct authored generator and licensed scan evidence")
    image_paths = set()
    for row in rows:
        asset = row["asset"]
        descriptor = document(candidate, f"data/entities/{asset}/entity.json", require_digest(row.get("descriptor_sha256")))
        require(descriptor["id"] == asset and descriptor["revision"] == row["revision"] and _camera(row.get("camera"))
                and isinstance(row.get("lighting"), str) and 0 < len(row["lighting"].strip()) <= 120,
                "reviewed studio sample does not identify its exact released asset and comparison lighting")
        expected_lods = {item["file"]: item["sha256"] for item in descriptor["lods"]}
        require(len(expected_lods) == 3 and row["reviewed_lods"] == expected_lods,
                "studio review omits actual export files")
        for path, digest in expected_lods.items():
            artifact(candidate, f"data/entities/{asset}/{path}", digest)
        views = set(row["views"])
        require({"front", "side", "top", "ground-scale"} <= views, "studio review lacks pose or physical scale cues")
        if asset == HERO:
            maps = descriptor["material"]["maps"]
            expected_maps = {"base_color": maps["base_color"]["sha256"], "normal": maps["normal"]["sha256"],
                             "roughness": maps["metallic_roughness"]["sha256"], "metalness": maps["metallic_roughness"]["sha256"]}
            require({"authored-source", "grayscale", "tabletop-silhouette"} <= views and row["channels"] == expected_maps
                    and row["source_blend_sha256"] == descriptor["source_blend_sha256"],
                    "art review lacks exact generator source, LOD silhouette or used PBR channels")
        else:
            require(descriptor["usage_domain"] == "inspection_only" and "inspection-only" in views,
                    "scan review must retain its authored inspection scope")
        image_paths.add(_image(candidate, row, refs))
    require(len(image_paths) == 2 and len({refs[path] for path in image_paths}) == 2,
            "generator and scan review reuse the same captured sheet")
    return image_paths


def check_art_review(candidate, observations, trusted_plan, *, content_id, source_sha):
    """Validate exact review coverage and identify the agent who evaluated actual rendered evidence."""
    receipt, refs = native_record(candidate, observations, trusted_plan, "w05-blender", ART_REVIEW, "candidate-art-rubric",
                                  content_id=content_id, source_sha=source_sha)
    require(receipt.get("reviewer") == "agent" and receipt.get("method") == "fixed-view-rendered-candidate-review",
            "art proof lacks an attributable review of rendered candidate views")
    terrain = _terrain_review(candidate, receipt["terrain"], refs)
    studio = _studio_review(candidate, receipt["studio"], refs)
    require(not terrain & studio, "studio and terrain evidence refer to the same sheet")
    findings = receipt["rubric"]
    require(set(findings) == RUBRIC, "the technical-art rubric is incomplete")
    for name, finding in findings.items():
        paths = set(finding["images"])
        expected = studio if name in {"material-channels", "entity-silhouette-heading-scale"} else terrain
        require(finding.get("result") == "pass" and paths == expected and isinstance(finding.get("note"), str)
                and 8 <= len(finding["note"].strip()) <= 400, "art criterion was not evaluated on its complete image scope")
    comparison = receipt["wall_comparison"]
    before, after = _image(candidate, comparison["before"], refs), comparison["after"]
    after_views = next((item["views"] for item in receipt["terrain"] if item["path"] == after), [])
    require(source_is_valid(comparison.get("baseline_source_sha")) and comparison["baseline_source_sha"] != source_sha
            and comparison.get("disposition") == "resolved" and _camera(comparison.get("camera"))
            and comparison.get("context") == "same-camera-class-cut-wall" and after in terrain
            and any(view["mode"] == "opaque-class" and view["angle"] == "side"
                    and view["camera"] == comparison["camera"] for view in after_views)
            and before not in terrain | studio and refs[before] != refs[after],
            "review lacks the labeled before/after class cut-wall correction")
    return {"status": "pass", "kind": "candidate-art-rubric", "content_id": content_id,
            "scenes": len(terrain), "studio_assets": len(studio), "criteria": sorted(RUBRIC), "reviewer": "agent"}
