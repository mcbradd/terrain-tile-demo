"""Derive a measurement policy from an authenticated freeze and independent setup."""

import argparse
from hashlib import sha256
import json
import math
from pathlib import Path
import re
import subprocess
import sys
from tempfile import TemporaryDirectory

ROOT = Path(__file__).resolve().parents[2]
if __name__ == "__main__":
    sys.path[:0] = [str(ROOT), str(ROOT / "src")]

from tilepipe.evidence import EvidenceError, canonical_bytes, parse_json
from tilepipe.release_archive import ReleaseError, digest_file, require_digest
from tilepipe.release_build import verify_frozen
from tilepipe.release_github import exact_sha
from tilepipe.release_unity import AOIS
from tools.release.check_measurements import (
    CASES, CELLS, DISPOSAL_CHECKER_FILES, PROFILES, REFERENCE_CHECKER_FILES, WORKLOADS,
    _bind_capture_plans, checker_identity, frozen_capture_inputs,
)

VERSION = re.compile(r"\d+(?:\.\d+){1,4}")
SOFTWARE = re.compile(r"swiftshader|llvmpipe|software|warp|microsoft basic render", re.IGNORECASE)


def _check(value, reason):
    if not value:
        raise ReleaseError(reason)


def _contracts():
    # Import the normative workload objects in their original key order. Browser captures
    # hash JSON.stringify(workload), including that order.
    command = """
import {createHash} from 'node:crypto';
import {REFERENCE_LAYOUT} from './tools/capture/performance/reference_environment.mjs';
import {WORKLOADS} from './tools/capture/performance/workloads.mjs';
const workloadHashes = Object.fromEntries(WORKLOADS.map(workload => [
    workload.id, createHash('sha256').update(JSON.stringify(workload)).digest('hex'),
]));
console.log(JSON.stringify({ layout: REFERENCE_LAYOUT, workloadHashes }));
"""
    result = subprocess.run(["node", "--input-type=module", "-e", command], cwd=ROOT, capture_output=True,
                            check=True, timeout=15)
    return parse_json(result.stdout)


def _context(context):
    return isinstance(context, dict) and context.keys() == {"aoi", "profile"} and (
        context["aoi"] in AOIS and context["profile"] in PROFILES)


def _finite_vector(vector, length):
    try:
        return isinstance(vector, list) and len(vector) == length and all(
            type(value) in (float, int) and math.isfinite(value) for value in vector)
    except OverflowError:
        return False


def _camera(value):
    sizes = {"position": 3, "quaternion": 4, "projection": 16, "target": 3}
    return isinstance(value, dict) and value.keys() == sizes.keys() and all(
        _finite_vector(value[key], length) for key, length in sizes.items())


def _id(value):
    return isinstance(value, str) and bool(value.strip())


def _inventory(value):
    if not isinstance(value, dict) or value.keys() != {"passes", "textureIds"}:
        return False
    passes, textures = value["passes"], value["textureIds"]
    if not isinstance(passes, list) or not passes or not isinstance(textures, list) or not textures:
        return False
    return (
        all(isinstance(row, dict) and row.keys() == {"id", "scope"} and _id(row["id"]) and
            row["scope"] in {"terrain", "entities", "overhead"} for row in passes)
        and len({row["id"] for row in passes}) == len(passes)
        and {row["scope"] for row in passes} >= {"terrain", "overhead"}
        and any(row["id"] == "composite" and row["scope"] == "overhead" for row in passes)
        and all(_id(texture) for texture in textures)
        and len(set(textures)) == len(textures)
    )


def _surface_identity(aoi, profile, generation, surface):
    # Match the committed browser record rather than the plan's canonical key order.
    chunks = [{key: row[key] for key in ("id", "k", "sha256", "edge_sha256")} for row in surface["chunks"]]
    value = {"aoi": aoi, "profile": profile, "generation": generation, "coverage": "settled",
             "chunks": chunks, "textures": surface["textures"]}
    return sha256(json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode("utf-8")).hexdigest()


def _setup(document):
    _check(isinstance(document, dict) and document.keys() ==
           {"schema", "reference", "cases", "iteration", "disposal", "experience"} and document["schema"] == 1,
           "Provide the named reference setup, 30 planned cases, iteration/disposal scopes and stable browsers")
    reference = document["reference"]
    _check(isinstance(reference, dict) and reference.keys() == {"device", "browser", "browserVersion", "renderer"}
           and all(_id(value) for value in reference.values()) and reference["browser"] == "Chromium"
           and VERSION.fullmatch(reference["browserVersion"]) and not SOFTWARE.search(reference["renderer"]),
           "The independently planned reference requires a named hardware renderer and exact Chromium version")
    cases = document["cases"]
    _check(isinstance(cases, list) and len(cases) == len(CASES), "Provide 30 independently planned short cases")
    for case in cases:
        _check(isinstance(case, dict) and case.keys() == {"caseId", "generation", "camera", "resourceInventory"}
               and isinstance(case["caseId"], str) and case["caseId"] in CASES
               and type(case["generation"]) is int and case["generation"] > 0
               and _camera(case["camera"]) and _inventory(case["resourceInventory"]),
               "Each planned case needs an explicit settled generation, camera and renderer inventory")
    _check({case["caseId"] for case in cases} == CASES, "Independent short-case setup has missing or duplicate cases")
    iteration = document["iteration"]
    _check(isinstance(iteration, dict) and iteration.keys() == {"aoi"} and iteration["aoi"] in AOIS,
           "Select the AOI for the five exact-source cold/warm pairs")
    disposal = document["disposal"]
    _check(isinstance(disposal, dict) and disposal.keys() == {"first", "second", "cacheAllowance"} and
           _context(disposal["first"]) and _context(disposal["second"]) and
           disposal["first"]["aoi"] != disposal["second"]["aoi"] and
           disposal["first"]["profile"] != disposal["second"]["profile"], "Plan a disposal probe across AOIs and profiles")
    allowance = disposal["cacheAllowance"]
    _check(isinstance(allowance, dict) and allowance.keys() == {"geometries", "textures", "renderTargets"} and
           all(type(value) is int and value >= 0 for value in allowance.values()),
           "Declare the fixed allowance for each renderer cache counter before capture")
    experience = document["experience"]
    _check(isinstance(experience, dict) and experience.keys() == {"browser_versions"},
           "Plan the stable-browser experience separately")
    versions = experience["browser_versions"]
    _check(isinstance(versions, dict) and versions.keys() == {"chrome", "edge", "firefox"} and all(
        isinstance(value, str) and VERSION.fullmatch(value) for value in versions.values()),
        "Provide independent exact stable Chrome, Edge and Firefox versions")
    return {row["caseId"]: row for row in cases}


def prepare_policy(candidate, source_inputs, witness, setup):
    """Create a plan for a runtime already restored and verified by verify_frozen."""
    planned = _setup(setup)
    content_id = require_digest(witness["content_id"], "freeze content identity")
    source_sha = exact_sha(witness["source_sha"])
    contracts = _contracts()
    bindings, profiles, source = frozen_capture_inputs(candidate, content_id)
    _check(bindings["contentManifestSha256"] == witness["content_manifest_sha256"],
           "Frozen runtime does not match its independent detached manifest")
    checker = checker_identity(REFERENCE_CHECKER_FILES)
    rows = []
    for cell in CELLS:
        aoi, profile = cell.split("/")
        surface, _, hero_asset = source[(aoi, profile)]
        for workload in WORKLOADS:
            case_id = f"{cell}/{workload}"
            setup_case = planned[case_id]
            rows.append({
                "caseId": case_id, "aoi": aoi, "profile": profile, "workloadId": workload, "duration": "short",
                "contentId": content_id, "checkerHash": checker, "reference": setup["reference"],
                "workloadHash": contracts["workloadHashes"][workload], "layout": contracts["layout"],
                "activeSurfaceId": _surface_identity(aoi, profile, setup_case["generation"], surface),
                "camera": setup_case["camera"], "resourceInventory": setup_case["resourceInventory"],
                "budget": profiles[profile], **({"heroAsset": hero_asset} if workload != "B0" else {}),
            })
    performance = {
        "contentId": content_id, "checkerHash": checker, "cases": rows,
        "iteration": {
            "sourceSha": source_sha, "aoi": setup["iteration"]["aoi"],
            "checkerHash": digest_file(ROOT / "tools/capture/pipeline_iteration.py"),
            "uv_lock_sha256": digest_file(source_inputs / "uv.lock"),
            "package_lock_sha256": digest_file(source_inputs / "package-lock.json"),
        },
        "disposal": {**setup["disposal"], "checkerHash": checker_identity(DISPOSAL_CHECKER_FILES)},
    }
    return {"schema": 1, "content_id": content_id, "source_sha": source_sha,
            "performance": _bind_capture_plans(candidate, performance), "experience": setup["experience"]}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("frozen", "source-inputs", "trusted-freeze", "setup", "out"):
        parser.add_argument("--" + name, type=Path, required=True)
    parser.add_argument("--runtime-manifest-sha256", required=True)
    args = parser.parse_args()
    output = args.out.resolve()
    if output.is_relative_to(args.frozen.resolve()) or output.is_relative_to(args.source_inputs.resolve()):
        parser.error("Write policy outside the frozen archive and staged source inputs")
    if output.exists():
        parser.error("Policy output already exists")
    try:
        setup = parse_json(args.setup.read_bytes())
        _setup(setup)
        trusted = parse_json(args.trusted_freeze.read_bytes())
        with TemporaryDirectory(prefix="policy-freeze-") as scratch:
            candidate = Path(scratch) / "runtime"
            witness = verify_frozen(args.frozen, args.source_inputs, candidate,
                                    manifest_sha=args.runtime_manifest_sha256, trusted=trusted)
            policy = prepare_policy(candidate, args.source_inputs, witness, setup)
        with output.open("xb") as stream:
            stream.write(canonical_bytes(policy))
    except (EvidenceError, ReleaseError, KeyError, TypeError, OSError, StopIteration, subprocess.SubprocessError) as exc:
        parser.exit(1, f"Cannot prepare the trusted release policy: {exc}\n")


if __name__ == "__main__":
    main()
