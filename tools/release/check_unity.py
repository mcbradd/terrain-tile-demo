"""Replay and verify the immutable Unity companion and its matched views."""

from hashlib import sha256
import math
from pathlib import Path
import re
import subprocess
from urllib.parse import urlparse

from tilepipe.evidence import EvidenceError, canonical_bytes, manifest_id, observation_state, parse_json
from tilepipe.release_archive import ReleaseError, digest_file, require_digest, safe_path, tree_files
from tilepipe.release_images import MATCHED_UNITY_IMAGE_PATHS, presented_scene_regions, validate_image
from tilepipe.release_unity import AOIS, FULL_UNITY_BYTES, UNITY_FILES, verify_browser_evidence, verify_presented_frame

ROOT = Path(__file__).resolve().parents[2]
ROLE = "w06-reference-web"
RAW_PATH = f"evidence/samples/{ROLE}/web-smoke.json"
UNITY_REFERENCE_CHECKER_FILES = (
    "integrations/unity/tools/verify-web.mjs",
    "integrations/unity/tools/matched-views.mjs",
    "integrations/unity/tools/presentation.mjs",
    "tools/capture/performance/reference_environment.mjs",
    "tools/capture/performance/content_binding.mjs",
    "tools/release/check_unity.py",
    "src/tilepipe/release_unity.py",
    "src/tilepipe/release_images.py",
)
TERRAIN_POSE = {"position": {"x": -.24, "y": 1.24, "z": -1.85}, "target": {"x": .12, "y": .09, "z": 0},
                "verticalFov": 48, "near": .02, "far": 80}
_OBSERVATION = re.compile(r"evidence/observations/[a-z0-9][a-z0-9_-]*\.json")
_SOFTWARE = re.compile(r"swiftshader|llvmpipe|software|warp|microsoft basic render", re.IGNORECASE)


def _check(value, message):
    if not value:
        raise ReleaseError(message)


def unity_reference_checker_hash(source: Path) -> str:
    """Identify the qualification, capture binding and independent replay code."""
    files = {path: digest_file(source / path) for path in UNITY_REFERENCE_CHECKER_FILES}
    return sha256(canonical_bytes(files)).hexdigest()


def _reference_checker(checker_hash, source):
    checker_hash = require_digest(checker_hash, "Unity reference checker")
    _check(checker_hash == unity_reference_checker_hash(source),
           "Unity reference checker fingerprint does not match the reviewed source")
    return checker_hash


def _json(path):
    return parse_json(path.read_bytes())


def _portable(candidate, witness):
    path = candidate / "portable-manifest.json"
    _check(digest_file(path) == witness["portable_manifest_sha256"], "Unity frozen portable manifest digest differs")
    portable = _json(path)
    source = witness["source_sha"]
    unity = witness["unity"]
    _check(unity["source_sha"] == source and "source_sha" not in portable and portable["schema"] == 1 and
           portable["profile"] == "workstation" and [row["id"] for row in portable["aois"]] == AOIS,
           "Unity portable input source or profile differs")
    return portable


def _geometry(candidate, portable):
    approved = {item["path"]: item["sha256"] for item in portable["files"]}
    for row in portable["aois"]:
        aoi = row["id"]
        root = candidate / "data" / aoi
        tile = _json(root / "tile.json")
        _check(tile["tile_id"] == aoi and _json(root / "scene.json")["aoi"] == aoi and
               tile["terrain_geometry"]["grid_sha256"] == row["grid_sha256"] and
               tile["crs"]["epsg"] == row["epsg"] and tile["crs"]["vertical_datum"] == row["datum"] == "NAVD88" and
               tile["origin"]["E0"] == row["east_origin_m"] and tile["origin"]["N_top"] == row["north_origin_m"] and
               tile["extent_m"] == row["extent_m"] and tile["table"]["scale"] == row["table_scale"] and
               tile["table"]["exaggeration_default"] == row["exaggeration"] and
               tile["height"]["min"] == row["height_min_m"] and tile["height"]["max"] == row["height_max_m"] and
               tile["scatter"]["classes"] == row["surface_classes"],
               f"Unity coordinate, source grid or surface class contract differs for {aoi}")
        for name in ("tile.json", "scene.json"):
            _check(digest_file(root / name) == approved[f"{aoi}/{name}"],
                   f"Unity portable {name} differs from the exact candidate for {aoi}")
    hero = portable["hero"]
    member = safe_path(hero["path"])
    _check(tuple(member) == ("ent_generator_portable_a", "ent_generator_portable_a_LOD0.glb") and
           {"baseColorTexture", "metallicRoughnessTexture", "normalTexture"}.issubset(hero["textures"]),
           "Unity portable studio asset is missing the approved source-scale PBR geometry")
    path = candidate.joinpath("data", "entities", *member)
    _check(digest_file(path) == hero["sha256"] and path.stat().st_size == hero["bytes"],
           "Unity generator studio uses different bytes from the workbench")


def _compare_camera(actual, expected):
    for field, value in expected.items():
        observed = actual[field]
        if isinstance(value, dict):
            _compare_camera(observed, value)
        else:
            _check(type(observed) in (int, float) and math.isclose(observed, value, rel_tol=0, abs_tol=5e-5),
                   f"Unity matched view differs at camera {field}")


def _studio_pose(hero):
    low, high = hero["min"], hero["max"]
    target = [(start + stop) / 2 for start, stop in zip(low, high)]
    radius = math.dist(low, high) / 2
    distance = radius / math.sin(math.radians(18.5)) * 1.12
    horizontal = distance * math.cos(.32)
    location = [target[0] + horizontal * math.sin(.68), target[1] + distance * math.sin(.32),
                target[2] + horizontal * math.cos(.68)]
    return {"position": dict(zip("xyz", location)), "target": dict(zip("xyz", target)),
            "verticalFov": 37, "near": radius / 30, "far": radius * 80}


def _images(match, portable, root, *, published):
    _check(match["contract"] == "terrain-and-studio-matched-views-v2", "Unknown Unity matched-view contract")
    grids = {row["id"]: row["grid_sha256"] for row in portable["aois"]}
    terrain = match["terrain"]
    _check(len(terrain) == 4 and {(row["aoi"], row["material"]) for row in terrain} ==
           {(aoi, material) for aoi in AOIS for material in ("terrain", "class")},
           "Unity matched terrain views do not cover both materials in both AOIs")
    named = {}
    for row in terrain:
        _check(row["gridSha256"] == grids[row["aoi"]], "Unity matched view uses a different source grid")
        _compare_camera(row["camera"], TERRAIN_POSE)
        _compare_camera(row["browserCamera"], TERRAIN_POSE)
        subject = f'{row["aoi"]}-{row["material"]}'
        named[subject] = row
    studio = match["studio"]
    _check(studio["glbSha256"] == portable["hero"]["sha256"] and
           studio["browserPreset"] == {"azimuth": .68, "elevation": .32, "verticalFov": 37},
           "Unity matched studio hero or camera preset differs")
    _compare_camera(studio["camera"], _studio_pose(portable["hero"]))
    named["generator-studio"] = studio
    images = {}
    revisions = set()
    for subject, record in named.items():
        for engine in ("browser", "unity"):
            image = record[engine]
            source_name = f"{subject}-{engine}.png"
            public_name = "evidence/images/" + source_name.replace("_", "-")
            _check(image["file"] == source_name and public_name in MATCHED_UNITY_IMAGE_PATHS,
                   "Unity image path is outside the approved matched views")
            path = root / (public_name if published else source_name)
            size = validate_image(path)
            _check(type(image["width"]) is int and type(image["height"]) is int and
                   size == (image["width"], image["height"]) and path.stat().st_size == image["bytes"] and
                   digest_file(path) == require_digest(image["sha256"]),
                   "Unity matched image does not identify the measured raster")
            _check(image["sha256"] not in images.values(), "Unity matched views reuse an identical raster")
            if engine == "unity":
                frame = image.get("presented")
                is_studio = subject == "generator-studio"
                aoi = AOIS[1] if is_studio else record["aoi"]
                verify_presented_frame(frame, aoi=aoi, material="class" if is_studio else record["material"],
                                       view="studio" if is_studio else "terrain", grid=grids[aoi])
                _check(frame["imageSha256"] == image["sha256"] and (frame["width"], frame["height"]) == size
                       and frame["revision"] not in revisions,
                       "Unity matched raster does not belong to a distinct presented scene")
                _, regions = presented_scene_regions(path)
                _check(regions == frame["regions"], "Unity matched scene pixels differ from the presented canvas proof")
                revisions.add(frame["revision"])
            images[public_name] = image["sha256"]
    return images


def _binding(raw, witness, checker_hash):
    content = witness["content_id"]
    manifest = witness["manifest"]
    expected = {"contentId": content, "checkerHash": checker_hash,
                "contentManifestSha256": witness["content_manifest_sha256"],
                "verifiedRuntimeFiles": sum(row["scope"] == "runtime" for row in manifest["files"])}
    _check(raw["contentId"] == content and raw["checkerHash"] == checker_hash and
           raw["portableProjectionSha256"] == witness["portable_manifest_sha256"] and
           raw["contentBinding"] == {"before": expected, "after": expected},
           "Unity capture did not verify the frozen viewer before and after playback")
    link = raw["linkedEntry"]
    unity_path = raw["prefix"]
    project = unity_path.removesuffix("unity/")
    _check(link["entryPath"] == unity_path and link["requestsBeforeStart"] == [unity_path] and
           link["returnPath"] in {project, project + "index.html", project + "report/"} and
           link["aoi"] == AOIS[1] and link["profile"] == "workstation" and
           isinstance(link["item"], str) and re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}", link["item"]) and
           link["item"] == link["entryItem"] == link["returnedItem"],
           "Unity linked entry did not preserve selection or defer the player download")
    elapsed = raw["monotonicMs"]["interactive"] - raw["monotonicMs"]["started"]
    _check(0 < elapsed <= 60_000 and math.isclose(raw["firstInteractiveMs"], elapsed, rel_tol=0, abs_tol=.5),
           "Unity reported startup is not supported by the measured interactive frame")


def _reference(raw, record):
    _check(raw["kind"] == "reference desktop WebGL smoke", "Unity reference evidence uses a non-reference browser")
    device, env = raw["referenceDevice"], record["environment"]
    hardware = device["hardware"]
    pci = hardware["devices"][0]
    _check(device["device"] == env["device"] and env["browser"] == {"name": "Chromium", "version": raw["browser"]} and
           env["renderer"] == device["renderer"] == hardware["glRenderer"] and not _SOFTWARE.search(device["renderer"]) and
           device["hasFocus"] is True and device["visibility"] == env["visibility"] == "visible" and
           hardware["webgl"] == "enabled" and hardware["softwareRendering"] is not True and
           all(type(pci[key]) is int and 0 < pci[key] < 0xffff for key in ("vendorId", "deviceId")) and
           env["viewport"] == {"width_px": device["viewport"]["width"], "height_px": device["viewport"]["height"],
                               "dpr": device["viewport"]["dpr"]},
           "Unity reference proof does not identify the named active hardware-backed desktop")
    for name, cap in {"firstInteractiveMs": 60_000, "totalEncodedBytes": FULL_UNITY_BYTES}.items():
        _check(record["values"][name] == raw[name] and record["thresholds"][name] == {"op": "<=", "limit": cap},
               "Unity reference claim differs from its observation or specified threshold")


def _replay(candidate, scratch, viewer_base, files, witness, checker_hash):
    unity = witness["unity"]
    receipt = scratch / "unity-replay-receipt.json"
    receipt.write_bytes(canonical_bytes({"web_built": True, "parity_variant_stripped": False, "aois": AOIS,
                                         "web_files": files, "web_download_bytes": unity["web_download_bytes"],
                                         "input_manifest_sha256": unity["manifest_sha256"]}))
    output = scratch / "unity-replay"
    prefix = urlparse(viewer_base).path.rstrip("/") + "/unity/"
    command = [
        "node", str(ROOT / "integrations/unity/tools/verify-web.mjs"), "--directory", str(candidate / "unity"),
        "--receipt", str(receipt), "--out", str(output), "--prefix", prefix, "--viewer-base", viewer_base,
        "--input", str(candidate / "portable-manifest.json"),
        "--content-manifest", str(candidate / "content-manifest.json"), "--checker-hash", checker_hash,
        "--content-manifest-sha256", witness["content_manifest_sha256"],
    ]
    # The software replay covers multiple scenes and recovery steps. Its process
    # deadline is independent of the per-frame and startup limits checked below.
    with (scratch / "unity-replay.stdout.log").open("xb") as stdout, (
        scratch / "unity-replay.stderr.log"
    ).open("xb") as stderr:
        result = subprocess.run(command, cwd=ROOT, stdout=stdout, stderr=stderr, timeout=360)
    _check(result.returncode == 0, "Fresh hosted Unity candidate replay failed (see replay logs)")
    return _json(output / "web-smoke.json"), output


def check_unity(candidate: Path, witness: dict, observations: dict, plan: dict, scratch: Path, *, viewer_base: str) -> dict:
    """Run the exact authorized compiled Unity player without regenerating it."""
    try:
        _check(not scratch.resolve().is_relative_to(candidate.resolve()), "Unity replay output must be outside the candidate")
        role = plan.get(ROLE, plan)
        location = observations[ROLE]
        _check(isinstance(location, str) and _OBSERVATION.fullmatch(location), "Invalid Unity observation role path")
        observation = _json(candidate / location)
        record = observation["record"]
        expected = {**role["context"], "content_id": witness["content_id"]}
        _check(role["kind"] == record["kind"] == "measured" and record["status"] == "pass" and
               observation_state(observation, expected, candidate) == "current",
               "The Unity reference observation does not identify this frozen content")
        checker_hash = _reference_checker(expected["checker_hash"], ROOT)
        raw_paths = {row["path"] for row in record["raw_samples"]}
        artifacts = {row["path"]: row["sha256"] for row in record["artifacts"]}
        _check(RAW_PATH in raw_paths and MATCHED_UNITY_IMAGE_PATHS <= artifacts.keys(),
               "Unity reference observation is missing its browser transcript or ten matched images")
        manifest_path = candidate / "content-manifest.json"
        manifest = _json(manifest_path)
        _check(manifest_id(manifest) == witness["content_id"] and
               digest_file(manifest_path) == witness["content_manifest_sha256"], "Unity witness content manifest digest differs")
        witness = {**witness, "manifest": manifest}
        unity = witness["unity"]
        for field in ("manifest_sha256", "editor_evidence_sha256", "package_lock_sha256", "archive_sha256", "web_inventory_sha256"):
            require_digest(unity[field], f"Unity {field}")
        files = [{**row, "path": row["path"].removeprefix("unity/")} for row in witness["runtime_files"]
                 if row["path"].startswith("unity/")]
        entries = {row["path"]: row for row in files}
        _check(entries.keys() == UNITY_FILES and len(files) == len(UNITY_FILES) and tree_files(candidate / "unity") == files and
               sha256(canonical_bytes(files)).hexdigest() == unity["web_inventory_sha256"] and
               0 < sum(row["bytes"] for row in files) == unity["web_download_bytes"] <= FULL_UNITY_BYTES,
               "Unity five-file candidate differs from the authenticated licensed runtime")
        portable = _portable(candidate, witness)
        _geometry(candidate, portable)
        raw = _json(candidate / RAW_PATH)
        for browser in (unity["hosted_browser"], raw):
            verify_browser_evidence(browser, entries, manifest_sha=unity["manifest_sha256"],
                                    inventory_sha=unity["web_inventory_sha256"])
        _binding(raw, witness, checker_hash)
        _reference(raw, record)
        images = _images(raw["matched"], portable, candidate, published=True)
        _check(images == {name: artifacts[name] for name in images}, "Unity matched images differ from the C01 artifact list")
        replay, directory = _replay(candidate, scratch, viewer_base, files, witness, checker_hash)
        verify_browser_evidence(replay, entries, manifest_sha=unity["manifest_sha256"], inventory_sha=unity["web_inventory_sha256"])
        _binding(replay, witness, checker_hash)
        _check(replay["kind"] == "local software WebGL smoke", "Fresh hosted replay attribution is invalid")
        _images(replay["matched"], portable, directory, published=False)
        return {"status": "pass", "content_id": witness["content_id"], "matched_images": len(images),
                "web_download_bytes": unity["web_download_bytes"], "reference_startup_ms": raw["firstInteractiveMs"],
                "hosted_replay_startup_ms": replay["firstInteractiveMs"]}
    except (EvidenceError, KeyError, TypeError, AttributeError, IndexError, OSError, subprocess.TimeoutExpired) as exc:
        raise ReleaseError("Unity candidate evidence is incomplete, malformed or timed out") from exc
