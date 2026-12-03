"""The trusted policy builder accepts plans and frozen bytes without timing observations."""

from copy import deepcopy
from hashlib import sha256
from pathlib import Path
import shutil
import subprocess
import sys

import pytest

from tilepipe.evidence import build_content_manifest, canonical_bytes, parse_json
from tilepipe.release_archive import ReleaseError, digest_file, tree_files
from tilepipe.release_build import freeze_runtime
from tilepipe.release_unity import UNITY_FILES
from tools.release.check_measurements import CASES, PROFILES, REFERENCE_CHECKER_FILES, checker_identity
from tools.release.prepare_policy import _setup, prepare_policy

ROOT = Path(__file__).resolve().parents[1]


def put(root, name, data):
    path = root / name
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)
    return sha256(data).hexdigest()


@pytest.fixture
def offline_setup():
    camera = {"position": [1, 2, 3], "quaternion": [0, 0, 0, 1], "target": [0, 0, 0],
              "projection": [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, -1, -1, 0, 0, -.04, 0]}
    inventory = {"passes": [{"id": "terrain", "scope": "terrain"}, {"id": "composite", "scope": "overhead"}],
                 "textureIds": ["terrain-height", "terrain-nao"]}
    return {
        "schema": 1,
        "reference": {"device": "Fixture desktop", "renderer": "Fixture GPU", "browser": "Chromium", "browserVersion": "159.0.1"},
        "cases": [{"caseId": case, "generation": 1, "camera": camera, "resourceInventory": inventory}
                  for case in sorted(CASES)],
        "iteration": {"aoi": "anza_borrego_01"},
        "disposal": {"first": {"aoi": "anza_borrego_01", "profile": "workstation"},
                     "second": {"aoi": "st_helens_01", "profile": "mobile_ar"},
                     "cacheAllowance": {"geometries": 0, "textures": 0, "renderTargets": 0}},
        "experience": {"browser_versions": {"chrome": "159.0.1", "edge": "159.0.1", "firefox": "150.0.1"}},
    }


@pytest.fixture
def frozen_inputs(tmp_path):
    candidate, source = tmp_path / "runtime", tmp_path / "source"
    for path in ("uv.lock", "package-lock.json", *(f"profiles/{p}.toml" for p in PROFILES)):
        put(source, path, (ROOT / path).read_bytes())
    hero = "ent_generator_portable_a"
    lods = []
    for n in range(3):
        name = f"{hero}_LOD{n}.glb"
        content_hash = put(candidate, f"data/entities/{hero}/{name}", name.encode())
        lods.append({"n": n, "file": name, "sha256": content_hash, "tris": 500 - n * 100})
    put(candidate, f"data/entities/{hero}/entity.json", canonical_bytes({"id": hero, "revision": 4, "lods": lods}))
    for aoi in ("anza_borrego_01", "st_helens_01"):
        prefix = f"data/{aoi}"
        textures, chunks = [], []
        for texture in ("height", "nao"):
            filename = f"{texture}.bin"
            digest = put(candidate, f"{prefix}/{filename}", filename.encode())
            textures.append({"id": texture, "file": filename, "sha256": digest})
        for x in range(4):
            for z in range(4):
                chunk = f"c{x}_{z}"
                lods = []
                for lod in range(3):
                    filename = f"terrain_{chunk}_lod{lod}.glb"
                    digest = put(candidate, f"{prefix}/{filename}", filename.encode())
                    lods.append({"k": lod, "file": filename, "sha256": digest, "edge_sha256": ["e" * 64] * 4})
                chunks.append({"id": chunk, "lods": lods})
        profiles = {profile: {"entity_lod": i, "selection": {row["id"]: i for row in chunks}}
                    for i, profile in enumerate(PROFILES)}
        put(candidate, f"{prefix}/tile.json", canonical_bytes({
            "tile_id": aoi, "textures": textures, "chunks": chunks, "profiles": profiles,
        }))
    manifest = build_content_manifest(source, candidate)
    manifest_sha = put(candidate, "content-manifest.json", canonical_bytes(manifest))
    witness = {"content_id": manifest["content_id"], "source_sha": "a" * 40, "content_manifest_sha256": manifest_sha}
    return candidate, source, witness


def test_policy_derives_case_budgets_active_surfaces_and_detector_fingerprints(frozen_inputs, offline_setup):
    policy = prepare_policy(*frozen_inputs, offline_setup)
    candidate, source, witness = frozen_inputs
    assert policy["schema"] == 1 and policy["content_id"] == witness["content_id"]
    assert policy["source_sha"] == witness["source_sha"]
    performance = policy["performance"]
    assert performance["checkerHash"] == checker_identity(REFERENCE_CHECKER_FILES)
    assert performance["iteration"]["uv_lock_sha256"] == digest_file(source / "uv.lock")
    rows = performance["cases"]
    assert len(rows) == 30 and {row["duration"] for row in rows} == {"short"}
    assert len({row["activeSurfaceId"] for row in rows}) == 6
    assert [len(row["selectedSurface"]["requiredFiles"]) for row in rows] == [18, 19, 19, 19, 19] * 6
    by_case = {row["caseId"]: row for row in rows}
    mobile = by_case["anza_borrego_01/mobile_ar/B1"]
    assert mobile["budget"]["frame_tris_max"] == 187_500
    assert mobile["layout"]["viewport"] == {"width": 1920, "height": 1080, "dpr": 1}
    assert mobile["heroAsset"]["payloadHash"] == mobile["selectedSurface"]["requiredFiles"][
        "data/entities/ent_generator_portable_a/ent_generator_portable_a_LOD1.glb"]


def test_policy_rejects_stale_frozen_tiles(frozen_inputs, offline_setup):
    candidate, source, witness = frozen_inputs
    (candidate / "data" / "anza_borrego_01" / "tile.json").write_text("{}", encoding="utf-8")
    with pytest.raises(ReleaseError, match="frozen source asset digest"):
        prepare_policy(candidate, source, witness, offline_setup)


def test_cli_checks_both_downloaded_freeze_and_independent_manifest(tmp_path, frozen_inputs, offline_setup):
    candidate, source, initial = frozen_inputs
    site = tmp_path / "site"
    shutil.copytree(candidate, site, ignore=shutil.ignore_patterns("content-manifest.json"))
    for name in ("index.html", "config.json", ".nojekyll"):
        put(site, name, name.encode())
    for name in UNITY_FILES:
        put(site / "unity", name, name.encode())
    portable = tmp_path / "raw-portable.json"
    portable.write_bytes(canonical_bytes({"schema": 1, "source_sha": initial["source_sha"]}))
    entries = tree_files(site / "unity")
    unity = {"source_sha": initial["source_sha"], "manifest_sha256": digest_file(portable), "archive_sha256": "b" * 64,
             "package_lock_sha256": "c" * 64, "editor_evidence_sha256": "d" * 64,
             "web_inventory_sha256": sha256(canonical_bytes(entries)).hexdigest(),
             "web_download_bytes": sum(row["bytes"] for row in entries)}
    frozen = tmp_path / "frozen"
    receipt = freeze_runtime(source, site, portable, unity, frozen, commit=initial["source_sha"], run_id=80, run_attempt=1)
    trusted, setup = tmp_path / "trusted.json", tmp_path / "setup.json"
    trusted.write_bytes(canonical_bytes({"id": 80, "attempt": 1, "source_sha": initial["source_sha"]}))
    setup.write_bytes(canonical_bytes(offline_setup))
    command = [sys.executable, str(ROOT / "tools/release/prepare_policy.py"), "--frozen", str(frozen),
               "--source-inputs", str(source), "--trusted-freeze", str(trusted), "--setup", str(setup)]
    rejected = tmp_path / "rejected.json"
    result = subprocess.run([*command, "--runtime-manifest-sha256", "0" * 64, "--out", str(rejected)],
                            cwd=ROOT, capture_output=True, text=True, timeout=20)
    assert result.returncode and "pinned manifest differs" in result.stderr
    assert not rejected.exists()
    output = tmp_path / "prepared.json"
    result = subprocess.run([*command, "--runtime-manifest-sha256", receipt["content_manifest_sha256"], "--out", str(output)],
                            cwd=ROOT, capture_output=True, text=True, timeout=20)
    assert result.returncode == 0, result.stderr
    assert parse_json(output.read_bytes())["content_id"] == receipt["content_id"]


@pytest.mark.parametrize(("problem", "message"), [
    ("missing_reference", "reference setup"), ("software", "hardware renderer"),
    ("missing_case", "30 independently"), ("duplicate", "missing or duplicate"),
    ("missing_camera", "explicit settled generation"), ("resource_summary", "renderer inventory"),
    ("threshold_override", "explicit settled generation"), ("version_placeholder", "stable Chrome"),
])
def test_policy_rejects_absent_or_observation_supplied_setup(offline_setup, problem, message):
    setup = deepcopy(offline_setup)
    if problem == "missing_reference":
        del setup["reference"]
    elif problem == "software":
        setup["reference"]["renderer"] = "SwiftShader"
    elif problem == "missing_case":
        setup["cases"].pop()
    elif problem == "duplicate":
        setup["cases"][0]["caseId"] = setup["cases"][1]["caseId"]
    elif problem == "missing_camera":
        del setup["cases"][0]["camera"]
    elif problem == "resource_summary":
        setup["cases"][0]["resourceInventory"] = {"status": "pass"}
    elif problem == "threshold_override":
        setup["cases"][0]["thresholds"] = {"p95": 200}
    elif problem == "version_placeholder":
        setup["experience"]["browser_versions"]["chrome"] = "latest"
    with pytest.raises(ReleaseError, match=message):
        _setup(setup)
