"""Recheck exact-candidate measurement artifacts for G6."""

from hashlib import sha256
import math
from pathlib import Path
import re
import subprocess
import tomllib

from tilepipe.evidence import EvidenceError, canonical_bytes, manifest_id, parse_json
from tilepipe.release_archive import ReleaseError, digest_file, require_digest, safe_path
from tilepipe.release_unity import AOIS

from tools.release.check_iteration import verify_iteration

ROOT = Path(__file__).resolve().parents[2]
PROFILES = ("workstation", "mobile_ar", "integrated_laptop")
WORKLOADS = ("B0", "B1", "B2", "B3", "B4")
CELLS = tuple(f"{aoi}/{profile}" for aoi in AOIS for profile in PROFILES)
CASES = {f"{cell}/{workload}" for cell in CELLS for workload in WORKLOADS}
_OBSERVATION_PATH = re.compile(r"evidence/observations/[a-z0-9][a-z0-9_-]*\.json")
_HERO = "ent_generator_portable_a"
REFERENCE_CHECKER_FILES = (
    "tools/capture/capture.mjs", "tools/capture/reference.mjs",
    *(f"tools/capture/performance/{name}.mjs" for name in (
        "archive", "capture_transport", "content_binding", "queries", "raw_acceptance", "reference_environment",
        "resources", "session", "timing", "validation", "workbench_setup", "workloads",
    )),
    "tools/release/check_measurements.py", "tools/release/check_performance.mjs",
    "tools/release/check_performance_surface.mjs", "tools/release/check_streaming_diagnostics.mjs",
    "viewer/src/resource_inventory.js",
    "viewer/src/streaming_telemetry.js",
)
DISPOSAL_CHECKER_FILES = (
    "tests/verify_resource_disposal.mjs", "tools/capture/performance/content_binding.mjs",
    "tools/capture/performance/resources.mjs", "tools/capture/performance/validation.mjs",
    "tools/release/check_disposal.mjs", "viewer/src/resource_inventory.js",
    "tools/capture/streaming_diagnostics.mjs", "tools/release/check_streaming_diagnostics.mjs",
    "viewer/src/streaming_telemetry.js",
)


def _check(test, message):
    if not test:
        raise ReleaseError(message)


def checker_identity(paths):
    return sha256(canonical_bytes({path: digest_file(ROOT / path) for path in paths})).hexdigest()


def _raw(candidate, observations, role, filename):
    location = observations.get(role, "")
    _check(isinstance(location, str) and _OBSERVATION_PATH.fullmatch(location) is not None,
           f"G6 has no approved observation for {role}")
    record = parse_json((candidate / location).read_bytes())["record"]
    relative = f"evidence/samples/{role}/{filename}"
    path = candidate / relative
    matches = [entry for entry in record["raw_samples"] if entry["path"] == relative]
    _check(record["kind"] == "measured" and record["status"] == "pass" and len(matches) == 1 and
           path.is_file() and digest_file(path) == matches[0]["sha256"],
           f"G6 observation does not bind the required raw bytes for {role}")
    return path, record


def _run_node(script, arguments, output):
    result = subprocess.run(["node", str(ROOT / "tools/release" / script), *map(str, arguments),
                             "--out", str(output)], cwd=ROOT, capture_output=True, text=True, timeout=100)
    if output.exists():
        document = parse_json(output.read_bytes())
    else:
        document = {}
    _check(result.returncode == 0 and document.get("status") == "pass",
           f"G6 raw checker {output.stem} failed: {document.get('errors', ['missing_or_invalid_proof'])}")
    return document


def _invoke_perf(scratch, role, raw, plan):
    path = scratch / f"{role}-plan.json"
    path.write_bytes(canonical_bytes(plan))
    return _run_node("check_performance.mjs", ["--raw", raw, "--plan", path], scratch / f"{role}.json")


def _context(record, plan):
    env, expected = record["environment"], plan["reference"]
    _check(
        record["content_id"] == plan["contentId"] and record["checker_hash"] == plan["checkerHash"] and
        record["workload_hash"] == plan["workloadHash"] and record["workload_id"] == plan["workloadId"] and
        record["aoi"] == plan["aoi"] and record["profile"] == plan["profile"] and
        record["measurement_scope"]["active_surface_id"] == plan["activeSurfaceId"] and
        env["device"] == expected["device"] and env["renderer"] == expected["renderer"] and
        env["browser"] == {"name": expected["browser"], "version": expected["browserVersion"]} and
        env["viewport"] == {"width_px": 1920, "height_px": 1080, "dpr": 1} and env["visibility"] == "visible" and
        env["refresh_hz"] == 60 and env["gpu_timing"] == "supported",
        "G6 timed observation context does not identify the planned surface and reference device",
    )


def _reported_timing(record, metrics):
    limits = {"p95": 20, "p99": 33.333, "slowFraction": .02, "gpuP95": 12}
    for key, limit in limits.items():
        value = record["values"][key]
        _check(type(value) in (int, float) and math.isclose(value, metrics[key], rel_tol=0, abs_tol=1e-9) and
               record["thresholds"][key] == {"op": "<=", "limit": limit},
               f"G6 published {key} differs from recomputed timing or the specified limit")


def _plans(performance):
    require_digest(performance["contentId"], "G6 content ID")
    require_digest(performance["checkerHash"], "G6 renderer checker hash")
    rows = performance["cases"]
    _check(len(rows) == len(CASES), "G6 trusted plan does not declare 30 short workloads")
    plans = {row["caseId"]: row for row in rows}
    _check(plans.keys() == CASES, "G6 trusted plan has missing, duplicate or unexpected workload IDs")
    reference = rows[0]["reference"]
    for key, plan in plans.items():
        aoi, profile, workload = key.split("/")
        _check((plan["aoi"], plan["profile"], plan["workloadId"], plan["duration"]) == (aoi, profile, workload, "short") and
               plan["reference"] == reference and plan["contentId"] == performance["contentId"] and
               plan["checkerHash"] == performance["checkerHash"],
               "G6 trusted plan does not bind all workloads to one frozen reference context")
    return plans


def _manifest_asset(candidate, runtime, relative):
    _check(relative in runtime and digest_file(candidate / relative) == runtime[relative],
           f"G6 frozen source asset digest differs for {relative}")
    return parse_json((candidate / relative).read_bytes())


def _asset_path(directory, descriptor, runtime):
    name = descriptor["file"]
    _check(len(safe_path(name)) == 1, "G6 source asset path must be a single approved filename")
    relative = f"{directory}/{name}"
    _check(runtime.get(relative) == require_digest(descriptor["sha256"]),
           f"G6 active asset is outside the exact frozen runtime: {relative}")
    return relative


def frozen_capture_inputs(candidate, content_id):
    manifest_path = candidate / "content-manifest.json"
    manifest = parse_json(manifest_path.read_bytes())
    _check(manifest["kind"] == "content" and manifest_id(manifest) == content_id,
           "G6 independent plan identifies different frozen content")
    runtime = {row["path"]: row["sha256"] for row in manifest["files"] if row["scope"] == "runtime"}
    frozen_source = {row["path"]: row["sha256"] for row in manifest["files"] if row["scope"] == "source"}
    bindings = {"runtimeFiles": runtime, "verifiedRuntimeFiles": len(runtime),
                "contentManifestSha256": digest_file(manifest_path)}
    hero_dir = f"data/entities/{_HERO}"
    hero = _manifest_asset(candidate, runtime, f"{hero_dir}/entity.json")
    _check(hero["id"] == _HERO and type(hero["revision"]) is int and hero["revision"] > 0,
           "G6 frozen benchmark hero identity differs")
    profiles = {}
    for profile in PROFILES:
        relative = f"profiles/{profile}.toml"
        _check(digest_file(ROOT / relative) == frozen_source.get(relative),
               f"G6 profile caps are stale for {profile}")
        profiles[profile] = tomllib.loads((ROOT / relative).read_text(encoding="utf-8"))["budget"]
    source = {}
    for aoi in AOIS:
        directory = f"data/{aoi}"
        tile = _manifest_asset(candidate, runtime, f"{directory}/tile.json")
        _check(tile["tile_id"] == aoi, "G6 frozen tile AOI differs")
        textures = tile["textures"]
        _check(len(textures) == 2 and {row["id"] for row in textures} == {"height", "nao"},
               "G6 frozen terrain canonical texture inventory is incomplete")
        paths = {_asset_path(directory, texture, runtime): texture["sha256"] for texture in textures}
        chunks = {row["id"]: row for row in tile["chunks"]}
        _check(len(tile["chunks"]) == 16 and set(chunks) == {f"c{x}_{z}" for x in range(4) for z in range(4)},
               "G6 frozen terrain chunk inventory is incomplete")
        for profile in PROFILES:
            content_profile = tile["profiles"][profile]
            selection = content_profile["selection"]
            _check(set(selection) == set(chunks), "G6 frozen profile has incomplete chunk selection")
            required = dict(paths)
            approved_chunks = []
            for chunk_id in sorted(chunks):
                lod = next(row for row in chunks[chunk_id]["lods"] if row["k"] == selection[chunk_id])
                required[_asset_path(directory, lod, runtime)] = lod["sha256"]
                approved_chunks.append({"id": chunk_id, **{field: lod[field] for field in ("k", "sha256", "edge_sha256")}})
            lod = next(row for row in hero["lods"] if row["n"] == content_profile["entity_lod"])
            hero_file = _asset_path(hero_dir, lod, runtime)
            hero_asset = {"id": _HERO, "revision": hero["revision"], "lod": lod["n"],
                          "payloadHash": lod["sha256"], "triangles": lod["tris"]}
            source[(aoi, profile)] = (
                {"chunks": approved_chunks, "textures": [row["sha256"] for row in textures], "requiredFiles": required},
                hero_file, hero_asset,
            )
    return bindings, profiles, source


def _bind_capture_plans(candidate, performance):
    bindings, profiles, source = frozen_capture_inputs(candidate, performance["contentId"])
    _check(performance["checkerHash"] == checker_identity(REFERENCE_CHECKER_FILES),
           "G6 trusted reference plan checker differs from this verifier")
    cases = []
    for case in _plans(performance).values():
        surface, hero_path, hero_asset = source[(case["aoi"], case["profile"])]
        _check(all(case.get(key, value) == value for key, value in bindings.items()) and
               case["budget"] == profiles[case["profile"]], "G6 trusted case has stale runtime hashes or profile caps")
        if case["workloadId"] != "B0":
            _check(case["heroAsset"] == hero_asset, "G6 planned hero does not match the frozen profile LOD")
            surface = {**surface, "requiredFiles": {**surface["requiredFiles"], hero_path: hero_asset["payloadHash"]}}
        _check(case.get("selectedSurface", surface) == surface, "G6 trusted case selected surface differs from the freeze")
        cases.append({**case, **bindings, "selectedSurface": surface})
    return {**performance, "cases": cases}


def _timed(candidate, observations, performance, scratch):
    plans = _plans(performance)
    expected_roles = {f"w04-{case.replace('/', '-').lower()}" for case in CASES}
    expected_roles |= {f"w04-{case.replace('/', '-')}-sustained" for case in CELLS}
    expected_roles |= {"w04-cold-warm", "w04-switching-streaming"}
    _check({role for role in observations if role.startswith("w04-")} == expected_roles,
           "G6 has missing, duplicate or unexpected W04 observations")
    short = {}
    ranking_inputs = {}
    for key in CELLS:
        ranking_inputs[key] = []
        for workload in WORKLOADS:
            case = f"{key}/{workload}"
            role = f"w04-{case.replace('/', '-').lower()}"
            raw, record = _raw(candidate, observations, role, "capture.json")
            plan = plans[case]
            _context(record, plan)
            result = _invoke_perf(scratch, role, raw, plan)
            _reported_timing(record, result["timing"]["metrics"])
            short[case] = result
            if workload != "B0":
                ranking_inputs[key].append({"id": workload, "observation": result["timing"]})
    rank_path = scratch / "short-ranking-input.json"
    rank_path.write_bytes(canonical_bytes(ranking_inputs))
    rankings = _run_node("check_performance.mjs", ["--rank", rank_path], scratch / "rankings.json")["rankings"]
    sustained = {}
    for key in CELLS:
        rank = rankings[key]
        _check(rank["shortSuitePassed"], f"G6 a short workload failed for {key}")
        role = f"w04-{key.replace('/', '-')}-sustained"
        raw, record = _raw(candidate, observations, role, "capture.json")
        plan = {**plans[f"{key}/{rank['selected']}"], "duration": "sustained"}
        _context(record, plan)
        result = _invoke_perf(scratch, role, raw, plan)
        timing = result["timing"]
        _check(len(timing["windows"]) == 10 and timing["durationMs"] >= 300_000 and
               all(window["status"] == "pass" for window in timing["windows"]),
               f"G6 sustained observation lacks all ten passing windows for {key}")
        _reported_timing(record, timing["complete"]["metrics"])
        sustained[key] = {**rank, **result}
    return short, sustained


def _disposal_plan(candidate, performance):
    plan = {**performance["disposal"], "contentId": performance["contentId"]}
    _check(plan["checkerHash"] == checker_identity(DISPOSAL_CHECKER_FILES),
           "G6 trusted disposal checker differs from this verifier")
    manifest = parse_json((candidate / "content-manifest.json").read_bytes())
    _check(manifest["kind"] == "content" and manifest["content_id"] == plan["contentId"],
           "G6 disposal plan does not identify the verified frozen content")
    plan["runtimeFiles"] = sum(row["scope"] == "runtime" for row in manifest["files"])
    plan["contentManifestSha256"] = digest_file(candidate / "content-manifest.json")
    first, second = plan["first"], plan["second"]
    _check(first["aoi"] != second["aoi"] and first["profile"] != second["profile"],
           "G6 disposal probe must switch both AOI and profile")
    plan["contexts"] = {}
    for context in (first, second, {**first, "profile": second["profile"]}):
        aoi, profile = context["aoi"], context["profile"]
        _check(aoi in AOIS and profile in PROFILES, "G6 disposal plan has an unexpected context")
        root = candidate / "data" / aoi
        tile = parse_json((root / "tile.json").read_bytes())
        overview = parse_json((root / "startup.json").read_bytes())
        selection = tile["profiles"][profile]["selection"]
        settled = [{"id": chunk["id"], **next(row for row in chunk["lods"] if row["k"] == selection[chunk["id"]])}
                   for chunk in tile["chunks"]]
        refining = [chunk for batch in overview["batches"] for chunk in batch["chunks"]]
        budget = tomllib.loads((ROOT / "profiles" / f"{profile}.toml").read_text(encoding="utf-8"))["budget"]
        plan["contexts"][f"{aoi}/{profile}"] = {
            "budget": budget, "settled": sorted(settled, key=lambda row: row["id"]),
            "refining": sorted(refining, key=lambda row: row["id"]),
            "settledTextures": [row["sha256"] for row in tile["textures"]],
            "refiningTextures": [row["sha256"] for row in overview["textures"]],
        }
    return plan


def check_measurements(candidate: Path, observations: dict, performance_plan: dict, scratch: Path) -> dict:
    """Consume approved C01 observation paths and a trusted plan from the verifier."""
    try:
        performance_plan = _bind_capture_plans(candidate, performance_plan)
        short, sustained = _timed(candidate, observations, performance_plan, scratch)
        role = "w04-cold-warm"
        raw, observation = _raw(candidate, observations, role, "pipeline-iteration.json")
        plan = performance_plan["iteration"]
        _check(observation["content_id"] == performance_plan["contentId"] and
               observation["source_commit"] == plan["sourceSha"] and observation["checker_hash"] == plan["checkerHash"] and
               observation["aoi"] == plan["aoi"], "G6 iteration observation is stale")
        iteration = verify_iteration(parse_json(raw.read_bytes()), plan, candidate)
        raw, observation = _raw(candidate, observations, "w04-switching-streaming", "resource-disposal.json")
        plan = _disposal_plan(candidate, performance_plan)
        _check(observation["content_id"] == plan["contentId"] and observation["checker_hash"] == plan["checkerHash"],
               "G6 renderer disposal observation is stale")
        path = scratch / "disposal-plan.json"
        path.write_bytes(canonical_bytes(plan))
        disposal = _run_node("check_disposal.mjs", ["--raw", raw, "--plan", path], scratch / "disposal.json")
        raw, _ = _raw(candidate, observations, "w04-switching-streaming", "streaming-diagnostics.json")
        diagnostics = _run_node("check_streaming_diagnostics.mjs", ["--raw", raw, "--plan", path],
                                scratch / "streaming-diagnostics.json")
        return {"status": "pass", "short": short, "sustained": sustained, "iteration": iteration,
                "disposal": disposal, "streaming_diagnostics": diagnostics}
    except (EvidenceError, KeyError, TypeError, AttributeError, OSError, StopIteration, subprocess.TimeoutExpired) as exc:
        raise ReleaseError("G6 data is missing, malformed or failed its bounded checker") from exc
