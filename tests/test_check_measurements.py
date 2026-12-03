"""Synthetic contracts for the hosted G6 adapter and iteration proof."""

import copy
from hashlib import sha256

import pytest

from tilepipe.cli import build_stages
from tilepipe.evidence import canonical_bytes
from tilepipe.release_archive import ReleaseError
from tools.release import check_measurements

CONTENT, CHECKER, INPUT = "a" * 64, "b" * 64, "c" * 64
LIMITS = {"p95": 20, "p99": 33.333, "slowFraction": .02, "gpuP95": 12}
REFERENCE = {"device": "fixture-desktop", "browser": "Chromium", "browserVersion": "1", "renderer": "fixture-GPU"}


@pytest.fixture
def tools():
    return check_measurements


def write(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(canonical_bytes(value))
    return sha256(path.read_bytes()).hexdigest()


def metrics(workload):
    return {"p95": 16.6, "p99": 16.7, "slowFraction": 0, "gpuP95": 8 + int(workload[-1]) * .9}


def record(role, plan, candidate):
    evidence_file = f"evidence/samples/{role}/capture.json"
    sample_sha = write(candidate / evidence_file, {"fixture": role})
    observation = f"evidence/observations/{role}.json"
    write(candidate / observation, {"record": {"kind": "measured", "status": "pass",
          "content_id": CONTENT, "checker_hash": CHECKER, "aoi": plan["aoi"], "profile": plan["profile"],
          "workload_hash": INPUT, "workload_id": plan["workloadId"],
          "measurement_scope": {"active_surface_id": INPUT},
          "environment": {"device": REFERENCE["device"], "renderer": REFERENCE["renderer"],
                          "browser": {"name": REFERENCE["browser"], "version": REFERENCE["browserVersion"]},
                          "viewport": {"width_px": 1920, "height_px": 1080, "dpr": 1},
                          "visibility": "visible", "refresh_hz": 60, "gpu_timing": "supported"},
          "values": metrics(plan["workloadId"]),
          "thresholds": {key: {"op": "<=", "limit": value} for key, value in LIMITS.items()},
          "raw_samples": [{"path": evidence_file, "sha256": sample_sha}]}})
    return observation


def timing(plan):
    short = {"contractVersion": 1, "status": "pass", "unavailable": [], "metrics": metrics(plan["workloadId"]),
             "coverage": {"scheduled": 600, "validFrameIntervals": 600, "validGpuQueries": 600, "gpuDropReasons": []}}
    return {"status": "pass", "timing": short if plan["duration"] == "short" else
            {"status": "pass", "durationMs": 300_000, "windows": [{"status": "pass"}] * 10, "complete": short}}


@pytest.fixture
def timed_inputs(tmp_path, monkeypatch, tools):
    performance = {"contentId": CONTENT, "checkerHash": CHECKER, "cases": []}
    observations = {}
    for cell in tools.CELLS:
        aoi, profile = cell.split("/")
        for workload in tools.WORKLOADS:
            case = f"{cell}/{workload}"
            plan = {"caseId": case, "aoi": aoi, "profile": profile, "workloadId": workload,
                    "duration": "short", "contentId": CONTENT, "checkerHash": CHECKER,
                    "activeSurfaceId": INPUT, "workloadHash": INPUT, "reference": REFERENCE}
            performance["cases"].append(plan)
            role = f"w04-{case.replace('/', '-').lower()}"
            observations[role] = record(role, plan, tmp_path)
        role = f"w04-{cell.replace('/', '-')}-sustained"
        observations[role] = record(role, plan, tmp_path)
    observations.update({"w04-cold-warm": "separate fixture", "w04-switching-streaming": "separate fixture"})
    scratch = tmp_path / "scratch"
    scratch.mkdir()
    monkeypatch.setattr(tools, "_invoke_perf", lambda scratch, role, path, plan: timing(plan))
    return performance, observations, scratch


def test_g6_requires_all_30_workloads_and_derives_all_six_sustained_choices(tmp_path, tools, timed_inputs):
    performance, observations, scratch = timed_inputs
    short, sustained = tools._timed(tmp_path, observations, performance, scratch)
    assert len(short) == 30
    assert len(sustained) == 6
    assert all(row["selected"] == "B4" and len(row["timing"]["windows"]) == 10 for row in sustained.values())


@pytest.mark.parametrize(("problem", "message"), [
    ("missing", "missing"), ("duplicate_plan", "duplicate"), ("edited_raw", "raw bytes"),
    ("wrong_sustained", "context"), ("short_sustained", "ten passing windows"),
])
def test_g6_rejects_incomplete_or_stale_measurement_matrix(tmp_path, tools, timed_inputs, monkeypatch, problem, message):
    performance, observations, scratch = timed_inputs
    key = "w04-anza_borrego_01-workstation-b0"
    role = "w04-anza_borrego_01-workstation-sustained"
    if problem == "missing":
        del observations[key]
    elif problem == "duplicate_plan":
        performance["cases"][0] = performance["cases"][1]
    elif problem == "edited_raw":
        write(tmp_path / f"evidence/samples/{key}/capture.json", {"fixture": "edited"})
    elif problem == "wrong_sustained":
        plan = performance["cases"][1]
        record(role, plan, tmp_path)
    elif problem == "short_sustained":
        def short_record(scratch, role, path, plan):
            result = timing(plan)
            if plan["duration"] == "sustained":
                result["timing"]["windows"].pop()
            return result
        monkeypatch.setattr(tools, "_invoke_perf", short_record)
    with pytest.raises(ReleaseError, match=message):
        tools._timed(tmp_path, observations, performance, scratch)


def text(value):
    return canonical_bytes(value).decode()


def digest(value):
    return sha256(value.encode()).hexdigest()


def command(*args, elapsed=20, code=0):
    return {"command": ["tilepipe", *args], "wall_seconds": elapsed, "exit_code": code, "log_sha256": INPUT}


def stats(value):
    return {"samples": 5, "min": value, "max": value, "mean": value, "median": value, "sample_variance_s2": 0,
            "sample_stddev_s": 0}


@pytest.fixture
def iteration_inputs(tmp_path):
    aoi = "anza_borrego_01"
    dem_path = "data/source/anza_borrego_01/dem.tif"
    plan = {"aoi": aoi, "sourceSha": "d" * 40, "checkerHash": CHECKER, "uv_lock_sha256": INPUT,
            "package_lock_sha256": CONTENT}
    original = {"source": {"crop_sha256": INPUT}, "terrain_geometry": {"grid_sha256": CONTENT}}
    mutated = {"source": {"crop_sha256": CHECKER}, "terrain_geometry": {"grid_sha256": INPUT}}
    tile = write(tmp_path / "data" / aoi / "tile.json", original)
    scene = write(tmp_path / "data" / aoi / "scene.json", {"aoi": aoi})
    stages = dict.fromkeys(build_stages(), 1)
    total = len(stages)

    def sample(state, run, tile_digest):
        draft = {"build_info": text({"stage_seconds": stages, "total_seconds": total, "finished": run}),
                 "validation": text({"aoi": aoi, "results": [{"scope": "tile", "rule": "GEO-01", "status": "PASS"}]}),
                 "output_ledger": f"{scene}  scene.json\n{tile_digest}  tile.json\n"}
        receipt = {"start_state": state, "build": command("build", "--aoi", aoi),
                   "validation": command("validate", "--aoi", aoi, elapsed=1),
                   "recorded_stage_seconds": stages, "recorded_stage_sum_seconds": total,
                   "build_info_sha256": digest(draft["build_info"]), "validation_sha256": digest(draft["validation"]),
                   "outputs_ledger_sha256": digest(draft["output_ledger"]), "output_file_count": 2}
        return draft, receipt

    raw_runs, receipts = [], []
    for i in range(1, 6):
        cold, c = sample("cold", 2*i, tile)
        warm, w = sample("warm", 2*i+1, tile)
        raw_runs.append({"cold": cold, "warm": warm})
        receipts.append({"number": i, "cold": c, "warm": w})
    stats_by_kind = {"build_wall_seconds": stats(20), "validation_wall_seconds": stats(1),
                     "stage_sum_seconds": stats(total), "stage_seconds": {stage: stats(1) for stage in stages}}
    summary = {"cold": stats_by_kind, "warm": stats_by_kind,
               "paired_warm_minus_cold_build_wall_seconds": stats(0)}
    inputs = text({"source_files": {dem_path: INPUT, "uv.lock": INPUT, "package-lock.json": CONTENT},
                   "portable_entity_files": {"hero.glb": INPUT}})
    amended_tile = text(mutated)
    stale = text({"aoi": aoi, "results": [{"scope": "tile", "rule": "GEO-01", "status": "FAIL"}]})
    rebake, x = sample("warm", 12, digest(amended_tile))
    repeated, y = sample("warm", 13, digest(amended_tile))
    change = {"stale_validation": command("validate", "--aoi", aoi, code=1), "stale_validation_sha256": digest(stale),
              "stale_failure_rules": ["GEO-01"], "prep_before_regen": command("build", "--aoi", aoi, "--to", "prep"),
              "scene_regen": command("scene", "--aoi", aoi, "--regen"), "rebuild": x, "repeat": y,
              "changed_output_paths": ["tile.json"], "after_sha256": CHECKER, "before_sha256": INPUT,
              "grid_after_sha256": INPUT, "grid_before_sha256": CONTENT, "published_source_sha256": CHECKER,
              "changed_samples": 4, "path": dem_path}
    report = {"schema": 1, "kind": "terrain-pipeline-iteration", "scope": "candidate-local",
              "source_sha": plan["sourceSha"], "checker_sha256": CHECKER, "aoi": aoi, "summary": summary,
              "machine": {"label": "fixture"}, "protocol": dict.fromkeys(
                  ("cold", "warm", "outside_timing", "cache_limits", "resource_scope", "validation"), "fixture boundary"),
              "input_manifest_sha256": digest(inputs), "pairs": receipts, "mutation": change,
              "toolchain": {"uv_lock_sha256": INPUT, "package_lock_sha256": CONTENT, "python_packages": {"fixture": "1"},
                            "tilepipe_package": "src/tilepipe/__init__.py"},
              "preparation": command("entities", "--no-blender")}
    artifact = {"schema": 1, "report": report, "inputs": inputs, "pairs": raw_runs,
                "mutation": {"stale_validation": stale, "tile": amended_tile, "rebuild": rebake, "repeat": repeated}}
    return artifact, plan


def test_five_pairs_recompute_from_raw_build_and_mutation_ledgers(tmp_path, tools, iteration_inputs):
    artifact, plan = iteration_inputs
    result = tools.verify_iteration(artifact, plan, tmp_path)
    assert result["pairs"] == 5
    assert result["mutated_outputs"] == 1
    assert result["summary"]["cold"]["build_wall_seconds"]["mean"] == 20


@pytest.mark.parametrize(("problem", "message"), [
    ("omitted", "five ordered"), ("repeat", "reused identical"), ("claimed", "claimed means"),
    ("stale", "stale-source"), ("mutation", "propagate changed"), ("toolchain", "toolchain"),
    ("skipped_geo", "normal validator rows"),
])
def test_cold_warm_cannot_pass_from_aggregate_claims(tmp_path, tools, iteration_inputs, problem, message):
    artifact, plan = iteration_inputs
    report = artifact["report"]
    if problem == "omitted":
        artifact["pairs"].pop()
    elif problem == "repeat":
        report["pairs"][1]["warm"] = copy.deepcopy(report["pairs"][0]["warm"])
    elif problem == "claimed":
        report["summary"]["cold"]["build_wall_seconds"]["mean"] += 2
    elif problem == "stale":
        artifact["mutation"]["stale_validation"] = artifact["pairs"][0]["cold"]["validation"]
    elif problem == "mutation":
        report["mutation"]["grid_after_sha256"] = report["mutation"]["grid_before_sha256"]
    elif problem == "toolchain":
        report["toolchain"]["tilepipe_package"] = "an editable external source"
    elif problem == "skipped_geo":
        skipped = artifact["pairs"][0]["cold"]["validation"].replace('"PASS"', '"SKIP"')
        artifact["pairs"][0]["cold"]["validation"] = skipped
        report["pairs"][0]["cold"]["validation_sha256"] = digest(skipped)
    with pytest.raises(ReleaseError, match=message):
        tools.verify_iteration(artifact, plan, tmp_path)
