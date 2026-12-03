"""Verify raw files of an isolated cold/warm iteration."""

import argparse
from hashlib import sha256
import math
from pathlib import Path
import statistics

from tilepipe.cli import build_stages
from tilepipe.evidence import canonical_bytes, parse_json
from tilepipe.release_archive import ReleaseError, require_digest, safe_path


def _check(condition, reason):
    if not condition:
        raise ReleaseError(reason)


def _digest(text):
    return sha256(text.encode("utf-8")).hexdigest()


def _run_documents(directory):
    return {key: (directory / filename).read_bytes().decode("utf-8") for key, filename in (
        ("build_info", "build_info.json"), ("validation", "validation.json"), ("output_ledger", "outputs.sha256"),
    )}


def collect_iteration(directory: Path) -> dict:
    """Package the original UTF-8 ledgers without changing their recorded digests."""
    return {
        "schema": 1, "report": parse_json((directory / "pipeline-iteration.json").read_bytes()),
        "inputs": (directory / "inputs.json").read_bytes().decode("utf-8"),
        "pairs": [{state: _run_documents(directory / f"pair-{index:02d}" / state) for state in ("cold", "warm")}
                  for index in range(1, 6)],
        "mutation": {
            "stale_validation": (directory / "mutation/stale-validation.json").read_bytes().decode("utf-8"),
            "tile": (directory / "mutation/mutated-tile.json").read_bytes().decode("utf-8"),
            **{state: _run_documents(directory / "mutation" / state) for state in ("rebuild", "repeat")},
        },
    }


def _command(result, *args, code=0):
    elapsed = result["wall_seconds"]
    _check(result["command"] == ["tilepipe", *args] and type(result["exit_code"]) is int and result["exit_code"] == code and
           type(elapsed) in (int, float) and math.isfinite(elapsed) and elapsed > 0,
           "iteration command did not observe the expected real process result")
    require_digest(result["log_sha256"], "iteration command log digest")
    return elapsed


def _validation(text, aoi):
    doc = parse_json(text.encode("utf-8"))
    rows = [row for row in doc["results"] if not row["scope"].startswith("fixture:")]
    geo = [row for row in rows if row["rule"] == "GEO-01" and row["scope"] == "tile"]
    _check(doc["aoi"] == aoi and len(geo) == 1 and geo[0]["status"] in {"PASS", "FAIL"} and
           all(row["status"] in {"PASS", "FAIL", "WARN", "SKIP"} for row in rows),
           "iteration lacks the normal validator rows for the expected AOI")
    return {row["rule"] for row in rows if row["status"] == "FAIL"}


def _ledgers(raw, receipt, aoi, state):
    _check(receipt["start_state"] == state, "iteration cold and warm start states differ")
    wall = _command(receipt["build"], "build", "--aoi", aoi)
    validation_wall = _command(receipt["validation"], "validate", "--aoi", aoi)
    for field, sha_field in (("build_info", "build_info_sha256"), ("validation", "validation_sha256"),
                             ("output_ledger", "outputs_ledger_sha256")):
        _check(_digest(raw[field]) == receipt[sha_field], f"iteration raw {field} differs from its command receipt")
    info = parse_json(raw["build_info"].encode())
    stage_seconds = info["stage_seconds"]
    _check(stage_seconds.keys() == set(build_stages()) and stage_seconds == receipt["recorded_stage_seconds"] and
           all(type(value) in (int, float) and math.isfinite(value) and value >= 0 for value in stage_seconds.values()) and
           info["total_seconds"] == receipt["recorded_stage_sum_seconds"] and
           math.isclose(sum(stage_seconds.values()), info["total_seconds"], abs_tol=.001) and
           0 < info["total_seconds"] <= wall + .001,
           "iteration build times are not supported by the actual stage ledger")
    _check(not _validation(raw["validation"], aoi), "iteration normal validation has failing rules")
    entries = {}
    for line in raw["output_ledger"].splitlines():
        digest, separator, name = line.partition("  ")
        _check(separator and name not in entries, "iteration output ledger has a duplicate or malformed row")
        safe_path(name)
        entries[name] = require_digest(digest, "iteration output digest")
    _check(len(entries) == receipt["output_file_count"] and {"tile.json", "scene.json"} <= entries.keys(),
           "iteration output inventory is incomplete")
    return entries, (wall, validation_wall, info["total_seconds"], stage_seconds)


def _statistics(observations):
    return {"samples": len(observations), "min": min(observations), "max": max(observations),
            "mean": statistics.mean(observations), "median": statistics.median(observations),
            "sample_variance_s2": statistics.variance(observations), "sample_stddev_s": statistics.stdev(observations)}


def verify_iteration(artifact: dict, plan: dict, candidate: Path) -> dict:
    report = artifact["report"]
    aoi = plan["aoi"]
    _check(artifact["schema"] == report["schema"] == 1 and report["kind"] == "terrain-pipeline-iteration" and
           report["scope"] == "candidate-local" and report["source_sha"] == plan["sourceSha"] and
           report["checker_sha256"] == plan["checkerHash"] and report["aoi"] == aoi,
           "iteration evidence has stale source, AOI or checker identity")
    _check(isinstance(report["machine"]["label"], str) and report["machine"]["label"].strip() and
           all(isinstance(report["protocol"][key], str) and report["protocol"][key].strip() for key in
               ("cold", "warm", "outside_timing", "cache_limits", "resource_scope", "validation")),
           "iteration evidence lacks a named machine or documented cache protocol")
    hashes = ("uv_lock_sha256", "package_lock_sha256")
    inputs = parse_json(artifact["inputs"].encode())
    _check(_digest(artifact["inputs"]) == report["input_manifest_sha256"] and
           all(report["toolchain"][key] == plan[key] for key in hashes) and
           [inputs["source_files"][key] for key in ("uv.lock", "package-lock.json")] == [plan[key] for key in hashes] and
           inputs["portable_entity_files"] and report["toolchain"]["python_packages"] and
           report["toolchain"]["tilepipe_package"] == "src/tilepipe/__init__.py",
           "iteration source or toolchain input hashes differ from the trusted plan")
    _command(report["preparation"], "entities", "--no-blender")
    cases, receipts = artifact["pairs"], report["pairs"]
    _check(len(cases) == len(receipts) == 5 and [pair["number"] for pair in receipts] == [1, 2, 3, 4, 5],
           "iteration must include five ordered cold/warm pairs")
    _check(len({pair[state]["build_info_sha256"] for pair in receipts for state in ("cold", "warm")}) == 10,
           "iteration reused identical build timing evidence across runs")
    samples = {"cold": [], "warm": []}
    baseline = None
    for case, receipt in zip(cases, receipts):
        for state in samples:
            entries, timing = _ledgers(case[state], receipt[state], aoi, state)
            if baseline is None:
                baseline = entries
            _check(entries == baseline, "iteration unchanged cold/warm outputs diverged")
            samples[state].append(timing)

    tile_bytes = (candidate / "data" / aoi / "tile.json").read_bytes()
    scene_bytes = (candidate / "data" / aoi / "scene.json").read_bytes()
    _check(baseline["tile.json"] == sha256(tile_bytes).hexdigest() and baseline["scene.json"] == sha256(scene_bytes).hexdigest(),
           "iteration outputs do not identify the frozen terrain and scene")

    mutation, raw = report["mutation"], artifact["mutation"]
    _command(mutation["stale_validation"], "validate", "--aoi", aoi, code=1)
    failures = _validation(raw["stale_validation"], aoi)
    _check(_digest(raw["stale_validation"]) == mutation["stale_validation_sha256"] and
           "GEO-01" in failures and failures == set(mutation["stale_failure_rules"]),
           "iteration mutation failed to demonstrate the actual stale-source rejection")
    _command(mutation["prep_before_regen"], "build", "--aoi", aoi, "--to", "prep")
    _command(mutation["scene_regen"], "scene", "--aoi", aoi, "--regen")
    after, _ = _ledgers(raw["rebuild"], mutation["rebuild"], aoi, "warm")
    repeat, _ = _ledgers(raw["repeat"], mutation["repeat"], aoi, "warm")
    changes = sorted(name for name in baseline.keys() | after.keys() if baseline.get(name) != after.get(name))
    _check(after == repeat and "tile.json" in changes and changes == mutation["changed_output_paths"] and
           _digest(raw["tile"]) == after["tile.json"],
           "iteration mutation output is unchanged, stale or irreproducible")
    prior = parse_json(tile_bytes)
    changed = parse_json(raw["tile"].encode())
    source_sha = require_digest(mutation["after_sha256"], "mutated DEM digest")
    grid_sha = require_digest(mutation["grid_after_sha256"], "mutated grid digest")
    _check(type(mutation["changed_samples"]) is int and mutation["changed_samples"] > 0 and
           mutation["before_sha256"] == inputs["source_files"][mutation["path"]] == prior["source"]["crop_sha256"] != source_sha and
           changed["source"]["crop_sha256"] == mutation["published_source_sha256"] == source_sha and
           mutation["grid_before_sha256"] == prior["terrain_geometry"]["grid_sha256"] != grid_sha and
           changed["terrain_geometry"]["grid_sha256"] == grid_sha,
           "iteration mutation did not propagate changed DEM and source-grid provenance")

    summary = {}
    for state, values in samples.items():
        summary[state] = {name: _statistics([value[index] for value in values]) for index, name in enumerate(
            ("build_wall_seconds", "validation_wall_seconds", "stage_sum_seconds"))}
        summary[state]["stage_seconds"] = {stage: _statistics([value[3][stage] for value in values])
                                           for stage in build_stages()}
    summary["paired_warm_minus_cold_build_wall_seconds"] = _statistics([
        warm[0] - cold[0] for cold, warm in zip(samples["cold"], samples["warm"])
    ])
    _check(summary == report["summary"], "iteration claimed means or variance differ from the observed pairs")
    return {"aoi": aoi, "machine": report["machine"]["label"], "pairs": len(cases), "mutated_outputs": len(changes),
            "summary": summary}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--capture", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    with args.out.open("xb") as stream:
        stream.write(canonical_bytes(collect_iteration(args.capture)))
