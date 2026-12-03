"""Rank admitted reference captures and package exact W04 release observations."""

import argparse
from hashlib import sha256
from pathlib import Path
import shutil
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[2]
if __name__ == "__main__":
    sys.path[:0] = [str(ROOT), str(ROOT / "src")]

from tilepipe.evidence import EvidenceError, build_observation, canonical_bytes, parse_json
from tilepipe.release_archive import ReleaseError, digest_file
from tools.release.check_iteration import verify_iteration
from tools.release.check_measurements import (
    CELLS, WORKLOADS, _bind_capture_plans, _disposal_plan, _invoke_perf, _plans, _run_node,
)

TIMING_LIMITS = {"p95": 20, "p99": 33.333, "slowFraction": .02, "gpuP95": 12}
TIMING_UNITS = {"p95": "ms", "p99": "ms", "slowFraction": "fraction", "gpuP95": "ms"}


def write_json(path, value):
    with path.open("xb") as target:
        target.write(canonical_bytes(value))


def timed_role(case_id):
    return "w04-" + case_id.lower().replace("/", "-")


def environment(renderer, device, *, browser=None, viewport=None, reference=False):
    return {"renderer": renderer, "device": device, "browser": browser, "viewport": viewport,
            "visibility": "visible" if reference else None, "refresh_hz": 60 if reference else None,
            "power_state": None, "gpu_timing": "supported" if reference else None}


def timed_context(plan):
    ref = plan["reference"]
    return {"checker_hash": plan["checkerHash"], "workload_hash": plan["workloadHash"],
            "workload_id": plan["workloadId"], "aoi": plan["aoi"], "profile": plan["profile"],
            "environment": environment(ref["renderer"], ref["device"], reference=True,
                                       browser={"name": ref["browser"], "version": ref["browserVersion"]},
                                       viewport={"width_px": 1920, "height_px": 1080, "dpr": 1}),
            "measurement_scope": {"active_surface_id": plan["activeSurfaceId"],
                                  "boundary": ("Continuous 300-second reference run" if plan["duration"] == "sustained"
                                               else "600 contiguous reference frame intervals")}}


def role_contract(context, role, filenames):
    return {"kind": "measured", "context": context,
            "required_artifacts": [f"evidence/samples/{role}/{filename}" for filename in filenames]}


def add_record(stage, role, contract, policy, *, captured, units, values, limits):
    artifacts = [{"path": path, "sha256": digest_file(stage / path)} for path in contract["required_artifacts"]]
    observation = build_observation({
        "schema": 1, "kind": "measured", "status": "pass", "content_id": policy["content_id"],
        "source_commit": policy["source_sha"], "checker_version": "1", "captured_utc": captured,
        **contract["context"], "units": units, "values": values, "thresholds": limits,
        "artifacts": artifacts, "raw_samples": artifacts,
    })
    output = stage / "evidence/observations" / f"{role}.json"
    output.parent.mkdir(parents=True, exist_ok=True)
    write_json(output, observation)


def _case_json(path):
    if not path.is_file() or path.stat().st_size > 192 * 1024 * 1024:
        raise ReleaseError(f"Missing or oversize capture: {path.parent.name}/{path.name}")
    # Decode only after the bounded Node verifier has validated the complete trace.
    return parse_json(path.read_bytes())


def _compact(path, destination):
    if not path.is_file():
        raise ReleaseError(f"Missing reference capture: {path.parent.name}")
    destination.parent.mkdir(parents=True, exist_ok=True)
    result = subprocess.run(["node", str(ROOT / "tools/capture/compact_capture.mjs"),
                             "--raw", str(path), "--out", str(destination)],
                            cwd=ROOT, capture_output=True, timeout=60)
    if result.returncode:
        raise ReleaseError(f"Lossless capture compaction failed for {path.parent.name}")


def rank_short(captures, performance, scratch):
    plans = _plans(performance)
    groups, verified, failures = {}, {}, {}
    for cell in CELLS:
        groups[cell] = []
        for workload in WORKLOADS:
            case_id = f"{cell}/{workload}"
            role = timed_role(case_id)
            raw = captures / role / "capture.json"
            try:
                if not raw.is_file():
                    raise ReleaseError("required raw reference capture is missing")
                result = _invoke_perf(scratch, role, raw, plans[case_id])
            except (ReleaseError, subprocess.TimeoutExpired) as error:
                failures[role] = str(error)
                continue
            verified[role] = result
            if workload != "B0":
                groups[cell].append({"id": workload, "observation": result["timing"]})
    if failures:
        write_json(scratch / "short-failures.json", failures)
        raise ReleaseError("Reference ranking requires all 30 short captures to pass independent admission")
    inputs = scratch / "short-ranking-input.json"
    write_json(inputs, groups)
    rankings = _run_node("check_performance.mjs", ["--rank", inputs], scratch / "rankings.json")["rankings"]
    if set(rankings) != set(CELLS) or not all(row["shortSuitePassed"] for row in rankings.values()):
        raise ReleaseError("Reference ranking does not cover the complete short grid")
    return plans, verified, rankings


def package(captures, candidate, policy, performance, scratch, stage):
    plans, verified, rankings = rank_short(captures, performance, scratch)
    timed = {timed_role(case_id): plan for case_id, plan in plans.items()}
    for cell, rank in rankings.items():
        timed[timed_role(f"{cell}/sustained")] = {**plans[f"{cell}/{rank['selected']}"], "duration": "sustained"}
    roles = {}
    for role, plan in timed.items():
        raw = captures / role / "capture.json"
        contract = role_contract(timed_context(plan), role, ["capture.json"])
        destination = stage / contract["required_artifacts"][0]
        _compact(raw, destination)
        # Re-evaluate the exact packed bytes that will go into the draft.
        result = _invoke_perf(scratch, "pack-" + role, destination, plan)
        timing = result["timing"]
        metrics = timing["complete"]["metrics"] if plan["duration"] == "sustained" else timing["metrics"]
        if role in verified and result != verified[role]:
            raise ReleaseError(f"Reference capture changed after ranking: {role}")
        roles[role] = contract
        add_record(stage, role, contract, policy, captured=_case_json(destination)["capturedAt"],
                   units=TIMING_UNITS, values={key: metrics[key] for key in TIMING_LIMITS},
                   limits={key: {"op": "<=", "limit": cap} for key, cap in TIMING_LIMITS.items()})
    return {**roles, **package_diagnostics(captures, candidate, policy, performance, scratch, stage)}


def _scope(environment, *, aoi, profile, name, checker, payload, boundary):
    return {"aoi": aoi, "profile": profile, "workload_id": name, "checker_hash": checker,
            "workload_hash": sha256(canonical_bytes(payload)).hexdigest(), "environment": environment,
            "measurement_scope": {"boundary": boundary}}


def package_diagnostics(captures, candidate, policy, performance, scratch, stage):
    iteration_role, switch_role = "w04-cold-warm", "w04-switching-streaming"
    iteration_name = "pipeline-iteration.json"
    iteration_plan = performance["iteration"]
    source = captures / iteration_role / iteration_name
    bundle = _case_json(source)
    result = verify_iteration(bundle, iteration_plan, candidate)
    context = _scope(environment("offline build pipeline", result["machine"]), aoi=iteration_plan["aoi"],
                     profile="all-profiles", name="five-paired-cold-warm-builds", checker=iteration_plan["checkerHash"],
                     payload=iteration_plan, boundary="Exact source build and validation, five cold/warm pairs")
    iteration = role_contract(context, iteration_role, [iteration_name])
    output = stage / iteration["required_artifacts"][0]
    output.parent.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(source, output)
    values = {"pairs": result["pairs"], "mutated_outputs": result["mutated_outputs"],
              "cold_mean_s": result["summary"]["cold"]["build_wall_seconds"]["mean"],
              "warm_mean_s": result["summary"]["warm"]["build_wall_seconds"]["mean"]}
    add_record(stage, iteration_role, iteration, policy,
               captured=bundle["report"]["captured_utc"].replace("+00:00", "Z"),
               units={"pairs": "pairs", "mutated_outputs": "files", "cold_mean_s": "s", "warm_mean_s": "s"},
               values=values, limits={"pairs": {"op": "==", "limit": 5}})

    disposal = _disposal_plan(candidate, performance)
    planned = scratch / "disposal-plan.json"
    write_json(planned, disposal)
    names = ["resource-disposal.json", "streaming-diagnostics.json"]
    roots = [captures / switch_role / path for path in names]
    checked = [_run_node(script, ["--raw", raw, "--plan", planned], scratch / f"check-{name}")
               for script, raw, name in zip(("check_disposal.mjs", "check_streaming_diagnostics.mjs"), roots, names)]
    observed = [_case_json(raw) for raw in roots]
    if observed[0]["browser"] != observed[1]["browser"]:
        raise ReleaseError("Software resource captures used different browser versions")
    first = disposal["first"]
    context = _scope(environment("software WebGL", "Local software browser",
                                 browser={"name": "Chromium", "version": observed[0]["browser"]},
                                 viewport={"width_px": 1920, "height_px": 1080, "dpr": 1}),
                     aoi=first["aoi"], profile=first["profile"], name="interactive-streaming-and-disposal",
                     checker=disposal["checkerHash"], payload=performance["disposal"],
                     boundary="Separate software camera movement, rapid switch, debug and 20-cycle resource scope")
    switching = role_contract(context, switch_role, names)
    for source, path in zip(roots, switching["required_artifacts"]):
        destination = stage / path
        destination.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(source, destination)
    add_record(stage, switch_role, switching, policy,
               captured=max(row["capturedAt"] for row in observed),
               units={"cycles": "cycles", "movementCases": "cases", "rapidFrames": "frames", "debugFrames": "frames"},
               values={"cycles": checked[0]["cycles"], **{key: checked[1][key]
                       for key in ("movementCases", "rapidFrames", "debugFrames")}},
               limits={"cycles": {"op": "==", "limit": 20}, "movementCases": {"op": "==", "limit": 2}})
    return {iteration_role: iteration, switch_role: switching}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=("rank", "package"))
    for name in ("candidate", "policy", "captures", "scratch", "out"):
        parser.add_argument("--" + name, type=Path, required=True)
    args = parser.parse_args()
    candidate = args.candidate.resolve()
    if any(path.resolve().is_relative_to(candidate) for path in (args.scratch, args.out)):
        parser.error("Write output and scratch outside the authenticated runtime")
    try:
        if args.out.exists():
            raise ReleaseError("Use a fresh output path")
        args.scratch.mkdir()
        policy = parse_json(args.policy.read_bytes())
        if policy["schema"] != 1 or policy["content_id"] != policy["performance"]["contentId"]:
            raise ReleaseError("Invalid exact-frozen measurement policy")
        performance = _bind_capture_plans(candidate, policy["performance"])
        if args.mode == "rank":
            _, _, rankings = rank_short(args.captures, performance, args.scratch)
            write_json(args.out, rankings)
        else:
            args.out.mkdir()
            roles = package(args.captures, candidate, policy, performance, args.scratch, args.out)
            write_json(args.out / "w04-role-contracts.json", roles)
    except (EvidenceError, ReleaseError, OSError, KeyError, TypeError, subprocess.SubprocessError) as error:
        parser.exit(1, f"Cannot prepare W04 evidence: {error}\n")


if __name__ == "__main__":
    main()
