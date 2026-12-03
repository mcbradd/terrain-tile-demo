"""Synthetic verification fixtures. These do not supply product observations."""

from copy import deepcopy
import hashlib
from struct import pack
from zlib import compress, crc32

import pytest

from tilepipe.evidence import canonical_bytes
from tilepipe.release_archive import ReleaseError
from tilepipe.release_images import MATCHED_UNITY_IMAGE_PATHS, presented_scene_regions
from tilepipe.release_unity import AOIS
from tools.release.check_unity import (
    TERRAIN_POSE, UNITY_REFERENCE_CHECKER_FILES, _binding, _images, _portable, _reference,
    _reference_checker, _studio_pose, unity_reference_checker_hash,
)

CONTENTS = "a" * 64
CHECKER = "b" * 64
MANIFEST = "c" * 64
PORTABLE = "d" * 64
PREFIX = "/terrain-tile-demo/unity/"


def png(color, *, width=4, relief=False):
    def chunk(tag, data):
        return pack(">I", len(data)) + tag + data + pack(">I", crc32(tag + data))

    row = b"\x00" + b"".join(bytes((channel + (92 if relief and x % 5 < 2 else 0)) % 256
                                  for channel in color) for x in range(width))
    return (b"\x89PNG\r\n\x1a\n" +
            chunk(b"IHDR", pack(">IIBBBBB", width, width, 8, 2, 0, 0, 0)) +
            chunk(b"IDAT", compress(row * width)) + chunk(b"IEND", b""))


@pytest.fixture
def views(tmp_path):
    image_dir = tmp_path / "evidence" / "images"
    image_dir.mkdir(parents=True)
    portable = {"aois": [{"id": aoi, "grid_sha256": letter * 64} for aoi, letter in zip(AOIS, "ef")],
                "hero": {"sha256": "1" * 64, "min": [-.35, 0, -.45], "max": [.35, .85, .45]}}
    rows = {"contract": "terrain-and-studio-matched-views-v2", "terrain": []}

    def images(subject, aoi, material, view, grid):
        pair = {}
        revision = len(rows["terrain"]) + 1
        for number, engine in enumerate(("browser", "unity")):
            file = f"{subject}-{engine}.png"
            image = png(bytes((20 + revision, 25 + number, 45)), width=80, relief=True)
            path = image_dir / file.replace("_", "-")
            path.write_bytes(image)
            pair[engine] = {"file": file, "bytes": len(image), "sha256": hashlib.sha256(image).hexdigest(),
                            "width": 80, "height": 80}
            if engine == "unity":
                _, regions = presented_scene_regions(path)
                pair[engine]["presented"] = {"revision": revision, "aoi": aoi, "material": material, "view": view,
                    "grid": grid, "imageSha256": pair[engine]["sha256"], "width": 80, "height": 80, "regions": regions}
        return pair

    for row in portable["aois"]:
        for material in ("terrain", "class"):
            rows["terrain"].append({"aoi": row["id"], "material": material, "gridSha256": row["grid_sha256"],
                                    "camera": deepcopy(TERRAIN_POSE), "browserCamera": deepcopy(TERRAIN_POSE),
                                    **images(f'{row["id"]}-{material}', row["id"], material, "terrain", row["grid_sha256"])})
    rows["studio"] = {"glbSha256": portable["hero"]["sha256"], "camera": _studio_pose(portable["hero"]),
                      "browserPreset": {"azimuth": .68, "elevation": .32, "verticalFov": 37},
                      **images("generator-studio", AOIS[1], "class", "studio", portable["aois"][1]["grid_sha256"])}
    return rows, portable


def test_matched_view_verifier_joins_all_ten_actual_pngs(tmp_path, views):
    rows, portable = views
    assert _images(rows, portable, tmp_path, published=True).keys() == MATCHED_UNITY_IMAGE_PATHS


@pytest.mark.parametrize(("problem", "reason"), [
    ("missing", "both materials"), ("camera", "camera"), ("grid", "source grid"),
    ("hero", "studio hero"), ("raster", "measured raster"), ("path", "image path"),
    ("edited_png", "measured raster"),
    ("splash_substitution", "pixels differ"), ("repeated_material_raster", "identical raster"),
    ("stale_revision", "distinct presented scene"),
])
def test_relabelled_or_incomplete_matched_views_fail(tmp_path, views, problem, reason):
    rows, portable = views
    terrain = rows["terrain"][0]
    if problem == "missing":
        rows["terrain"].pop()
    elif problem == "camera":
        terrain["browserCamera"]["target"]["y"] += .001
    elif problem == "grid":
        terrain["gridSha256"] = "0" * 64
    elif problem == "hero":
        rows["studio"]["glbSha256"] = "0" * 64
    elif problem == "raster":
        terrain["unity"]["width"] = 5
    elif problem == "path":
        terrain["unity"]["file"] = "../else.png"
    elif problem == "edited_png":
        image = tmp_path / "evidence/images" / terrain["unity"]["file"].replace("_", "-")
        image.write_bytes(png(b"\x12\x34\x56"))
    elif problem in {"splash_substitution", "repeated_material_raster"}:
        image = terrain["unity"]
        path = tmp_path / "evidence/images" / image["file"].replace("_", "-")
        if problem == "splash_substitution":
            raw = png(b"\x1f\x1f\x1f", width=80)
        else:
            alternate = rows["terrain"][1]["unity"]
            raw = (tmp_path / "evidence/images" / alternate["file"].replace("_", "-")).read_bytes()
            image["presented"]["regions"] = alternate["presented"]["regions"]
        path.write_bytes(raw)
        image.update(sha256=hashlib.sha256(raw).hexdigest(), bytes=len(raw))
        image["presented"]["imageSha256"] = image["sha256"]
    elif problem == "stale_revision":
        rows["terrain"][1]["unity"]["presented"]["revision"] = terrain["unity"]["presented"]["revision"]
    with pytest.raises(ReleaseError, match=reason):
        _images(rows, portable, tmp_path, published=True)


def test_normalized_portable_projection_uses_its_own_authenticated_digest(tmp_path):
    projection = {"schema": 1, "profile": "workstation", "aois": [{"id": aoi, "extent_m": 2560} for aoi in AOIS]}
    data = canonical_bytes(projection)
    path = tmp_path / "portable-manifest.json"
    path.write_bytes(data)
    witness = {"source_sha": "0" * 40, "portable_manifest_sha256": hashlib.sha256(data).hexdigest(),
               "unity": {"source_sha": "0" * 40, "manifest_sha256": "a" * 64}}
    assert _portable(tmp_path, witness) == projection
    path.write_bytes(data + b"\n")
    with pytest.raises(ReleaseError, match="digest"):
        _portable(tmp_path, witness)


@pytest.fixture
def playback():
    binding = {"contentId": CONTENTS, "checkerHash": CHECKER, "verifiedRuntimeFiles": 2,
               "contentManifestSha256": MANIFEST}
    raw = {"kind": "reference desktop WebGL smoke", "contentId": CONTENTS, "checkerHash": CHECKER,
           "portableProjectionSha256": PORTABLE, "prefix": PREFIX,
           "contentBinding": {"before": binding.copy(), "after": binding.copy()},
           "linkedEntry": {"entryPath": PREFIX, "requestsBeforeStart": [PREFIX], "returnPath": "/terrain-tile-demo/report/",
                           "aoi": AOIS[1], "profile": "workstation", "item": "generator",
                           "entryItem": "generator", "returnedItem": "generator"},
           "monotonicMs": {"started": 1000.2, "interactive": 25476.1}, "firstInteractiveMs": 24476,
           "totalEncodedBytes": 56_080_800, "browser": "159.0",
           "referenceDevice": {"device": "fixture", "renderer": "GPU fixture", "hasFocus": True, "visibility": "visible",
                               "viewport": {"width": 1280, "height": 760, "dpr": 1},
                               "hardware": {"devices": [{"vendorId": 0x10de, "deviceId": 0x2401}],
                                            "glRenderer": "GPU fixture", "webgl": "enabled", "softwareRendering": False}}}
    witness = {"content_id": CONTENTS, "content_manifest_sha256": MANIFEST, "portable_manifest_sha256": PORTABLE,
               "manifest": {"files": [{"scope": "runtime"}, {"scope": "runtime"}, {"scope": "source"}]}}
    record = {"environment": {"device": "fixture", "browser": {"name": "Chromium", "version": "159.0"},
                              "renderer": "GPU fixture", "visibility": "visible",
                              "viewport": {"width_px": 1280, "height_px": 760, "dpr": 1}},
              "values": {"firstInteractiveMs": raw["firstInteractiveMs"], "totalEncodedBytes": raw["totalEncodedBytes"]},
              "thresholds": {"firstInteractiveMs": {"op": "<=", "limit": 60_000},
                             "totalEncodedBytes": {"op": "<=", "limit": 64 * 1024 * 1024}}}
    return raw, witness, record


def test_playback_claims_are_matched_to_the_exact_bound_candidate(playback):
    raw, witness, record = playback
    _binding(raw, witness, CHECKER)
    _reference(raw, record)


@pytest.mark.parametrize(("problem", "reason"), [
    ("different_manifest", "frozen viewer"), ("speculative", "defer"), ("stale_projection", "frozen viewer"),
    ("lost_selection", "preserve selection"),
    ("fake_startup", "interactive frame"), ("software", "non-reference"), ("fallback", "hardware-backed"),
])
def test_unbound_or_relabelled_playback_evidence_fails(playback, problem, reason):
    raw, witness, record = playback
    if problem == "different_manifest":
        raw["contentBinding"]["after"]["contentManifestSha256"] = "0" * 64
    elif problem == "speculative":
        raw["linkedEntry"]["requestsBeforeStart"].append(PREFIX + "Build/web.data")
    elif problem == "stale_projection":
        raw["portableProjectionSha256"] = "0" * 64
    elif problem == "lost_selection":
        raw["linkedEntry"]["returnedItem"] = None
    elif problem == "fake_startup":
        raw["firstInteractiveMs"] = 1000
    elif problem == "software":
        raw["kind"] = "local software WebGL smoke"
    elif problem == "fallback":
        raw["referenceDevice"]["hardware"]["softwareRendering"] = True
    with pytest.raises(ReleaseError, match=reason):
        _binding(raw, witness, CHECKER)
        _reference(raw, record)


@pytest.mark.parametrize("helper", [
    "tools/capture/performance/reference_environment.mjs",
    "tools/capture/performance/content_binding.mjs",
])
def test_reference_checker_rejects_helper_only_change(tmp_path, helper):
    assert helper in UNITY_REFERENCE_CHECKER_FILES
    for relative in UNITY_REFERENCE_CHECKER_FILES:
        path = tmp_path / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(relative.encode("ascii"))

    original = unity_reference_checker_hash(tmp_path)
    assert _reference_checker(original, tmp_path) == original
    (tmp_path / helper).write_bytes(b"changed qualification or binding bytes")
    with pytest.raises(ReleaseError, match="fingerprint"):
        _reference_checker(original, tmp_path)
    updated = unity_reference_checker_hash(tmp_path)
    assert updated != original
    assert _reference_checker(updated, tmp_path) == updated
