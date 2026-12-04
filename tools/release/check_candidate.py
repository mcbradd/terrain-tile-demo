"""Run independent G0–G6 gates against one sealed, immutable candidate."""
import argparse
import os
from pathlib import Path
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(ROOT), str(ROOT / "src")]

from tilepipe.evidence import canonical_bytes, parse_json, verify_release_manifest
from tilepipe.release_archive import ReleaseError, digest_file, tree_files
from tilepipe.release_ci import verify_core_ci
from tilepipe.release_art_review import check_art_review
from tilepipe.release_gate_inputs import verify_frozen_candidate, verify_visible_evidence
from tilepipe.release_github import GitHub, exact_sha
from tilepipe.release_operations import check_operations
from tilepipe.release_policy import REQUIRED_ROLES
from tilepipe.release_presentation import check_blender, check_presentation
from tilepipe.release_privacy import scan_candidate
from tilepipe.release_server import candidate_server
from tilepipe.release_startup import check_startup
from tools.release.check_geometry import check_geometry
from tools.release.check_hosted_experience import check_hosted_experience
from tools.release.check_measurements import check_measurements
from tools.release.live_experience import verify_fit_motion, verify_ui_timing


def passed(result, label):
    if result.get("status") != "pass":
        raise ReleaseError(f"{label} did not pass its complete independent checks")
    return result


def run_node(args, scratch, name, *, timeout=180):
    result = subprocess.run(["node", *map(str, args)], cwd=ROOT, capture_output=True,
                            encoding="utf-8", errors="replace", timeout=timeout)
    (scratch / f"{name}.stdout.txt").write_text(result.stdout, encoding="utf-8")
    (scratch / f"{name}.stderr.txt").write_text(result.stderr, encoding="utf-8")
    if result.returncode:
        raise ReleaseError(f"Independent {name} process failed (see external diagnostics)")
    return result


def core_browser(viewer_base, scratch):
    runner = ROOT / "tests/functional_matrix.mjs"
    expected = scratch / "expected-core.json"
    run_node([runner, "--phase", "candidate", "--list", "--out", expected], scratch, "core-list")
    manifest = parse_json(expected.read_bytes())
    for case in manifest["cases"]:
        run_node([runner, "--expected", expected, "--base-url", viewer_base, "--case-shard", case["id"],
                  "--out", scratch], scratch, case["id"])
    aggregate = scratch / "core-aggregate.json"
    run_node([runner, "--expected", expected, "--aggregate", scratch, "--out", aggregate], scratch, "core-aggregate")
    result = parse_json(aggregate.read_bytes())
    if result.get("passed") is not True:
        raise ReleaseError("Both-AOI candidate functional matrix did not pass")
    return result


def check_candidate(candidate, source_inputs, witness, roles, policy, scratch, *, source_commit,
                    project_base="/terrain-tile-demo/", api=None, experience_shards=None):
    """No mutation of candidate bytes; no missing producer or unavailable gate is a pass."""
    from tools.release.check_unity import check_unity
    from tilepipe.release_experience import check_experience, check_frozen_task_observation

    if {role: row["kind"] for role, row in roles.items()} != REQUIRED_ROLES:
        raise ReleaseError("Candidate roles differ from independent verifier policy")
    if (policy.get("schema") != 1 or policy.get("content_id") != witness["content_id"]
            or policy.get("source_sha") != witness["source_sha"]
            or policy.get("performance", {}).get("contentId") != witness["content_id"]):
        raise ReleaseError("Independent acceptance plan does not identify this frozen runtime")
    source_commit = exact_sha(source_commit)
    before = tree_files(candidate)
    verify_frozen_candidate(candidate, source_inputs, witness)
    release = parse_json((candidate / "release-manifest.json").read_bytes())
    verify_release_manifest(release, candidate)
    paths, observations = verify_visible_evidence(candidate, roles, content_id=witness["content_id"])
    identity = {"content_id": witness["content_id"], "source_sha": witness["source_sha"]}
    results = {}
    api = api or GitHub(os.environ.get("GH_TOKEN", ""))
    results["core_ci"] = verify_core_ci(api, source_commit)
    geometry = check_geometry(candidate, source_inputs)
    if geometry.get("pass") is not True or geometry.get("content_id") != witness["content_id"]:
        raise ReleaseError("Exact candidate geometry gate failed")
    results["geometry"] = geometry
    results["blender"] = passed(check_blender(candidate, observations, roles, **identity), "Native Blender")
    results["art"] = passed(check_art_review(candidate, observations, roles, **identity), "Technical art review")
    results["operations"] = passed(check_operations(candidate, observations, roles, **identity,
        pins=parse_json((ROOT / "tools/p4_demo/pins.json").read_bytes())), "Asset and Perforce operations")
    results["frozen_tasks"] = passed(check_frozen_task_observation(candidate,
        observations["w10-candidate-tasks"], roles["w10-candidate-tasks"], **identity,
        content_manifest_sha256=witness["content_manifest_sha256"],
        browser_versions=policy["experience"]["browser_versions"]), "Frozen runtime tasks")
    with candidate_server(candidate, project_base) as viewer_base:
        core = scratch / "core"
        core.mkdir()
        results["functional"] = core_browser(viewer_base, core)
        unity = scratch / "unity"
        unity.mkdir()
        results["unity"] = passed(check_unity(candidate, witness, paths, roles, unity, viewer_base=viewer_base), "Unity")
        experience = scratch / "experience"
        experience.mkdir()
        experience_identity = {**identity, "content_manifest_sha256": witness["content_manifest_sha256"],
                               "browser_versions": policy["experience"]["browser_versions"]}
        if experience_shards is None:
            observed = check_experience(candidate, viewer_base, experience, **experience_identity)
        else:
            observed = check_hosted_experience(candidate, experience_shards, experience, **experience_identity,
                                               finalization_source_sha=source_commit)
        results["experience"] = passed(observed, "Candidate experience")
        if results["experience"].get("scopes", {}).get("temporal_streaming") != "pass":
            raise ReleaseError("Temporal failure and bounded streaming checks are incomplete")
        smoke_versions = scratch / "smoke-browser-versions.json"
        smoke_versions.write_bytes(canonical_bytes(policy["experience"]["browser_versions"]))
        smoke_path = scratch / "experience-release-smoke.json"
        run_node([ROOT / "tools/release/candidate_experience_smoke.mjs", "--candidate", candidate,
            "--base-url", viewer_base, "--manifest-sha256", witness["content_manifest_sha256"],
            "--release-id", release["release_id"], "--browser-versions", smoke_versions,
            "--out", smoke_path], scratch, "experience-release-smoke", timeout=480)
        smoke = parse_json(smoke_path.read_bytes())
        rows = smoke.get("browsers", [])
        if (smoke.get("schema") != 1 or smoke.get("status") != "pass" or smoke.get("phase") != "candidate"
                or smoke.get("content_id") != witness["content_id"] or smoke.get("source_sha") != witness["source_sha"]
                or smoke.get("release_id") != release["release_id"]
                or smoke.get("content_manifest_sha256") != witness["content_manifest_sha256"]
                or smoke.get("release_manifest_sha256") != digest_file(candidate / "release-manifest.json")
                or len(rows) != 3 or {row["name"]: row["version"] for row in rows}
                    != policy["experience"]["browser_versions"]
                or any(len(row["S01"]["contexts"]) != 6 or row["S02"]["actual_viewed_id"] != release["release_id"]
                       or row["R01"]["actualWebGLContextLoss"] is not True
                       or row["R02"]["retryGenerations"] != 10 or row["R02"]["cancelBackCycles"] != 10
                       for row in rows)):
            raise ReleaseError("Exact candidate recovery and release smoke are incomplete or use the wrong identity")
        for row in rows:
            verify_ui_timing(row["timing"])
            verify_fit_motion(row["fit"],row["name"])
        results["experience_release_smoke"] = smoke
        playback_path = scratch / "playback.json"
        run_node([ROOT / "tools/release/check_playback.mjs", "--candidate", candidate,
            "--base-url", viewer_base, "--content-manifest-sha256", witness["content_manifest_sha256"],
            "--out", playback_path], scratch, "playback", timeout=300)
        playback = parse_json(playback_path.read_bytes())
        if (playback.get("kind") != "candidate-walkthrough-playback"
                or playback.get("content_id") != witness["content_id"]
                or playback.get("source_sha") != witness["source_sha"]
                or {row["name"]: row["version"] for row in playback.get("browsers", [])}
                    != policy["experience"]["browser_versions"]):
            raise ReleaseError("Fresh walkthrough playback identity or browser versions differ")
        results["fresh_playback"] = playback
    measurement = scratch / "measurement"
    measurement.mkdir()
    results["startup"] = passed(check_startup(candidate, observations, roles, scratch / "startup", **identity,
        content_manifest_sha256=witness["content_manifest_sha256"],
        reference=policy["performance"]["cases"][0]["reference"]), "Cold first-useful startup")
    results["measurements"] = passed(check_measurements(candidate, paths, policy["performance"], measurement), "Reference measurements")
    results["presentation"] = passed(check_presentation(candidate, observations, roles, **identity,
        project_base=project_base), "Walkthrough playback and visual review")
    results["privacy_bytes"] = passed(scan_candidate(candidate), "Publication byte privacy")
    if verify_core_ci(api, source_commit) != results["core_ci"]:
        raise ReleaseError("Core CI changed during candidate verification")
    if before != tree_files(candidate):
        raise ReleaseError("Candidate gates changed publication bytes")
    verify_release_manifest(release, candidate)
    (scratch / "gate-details.json").write_bytes(canonical_bytes(results))
    return {f"G{number}": "pass" for number in range(7)}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("candidate", "source-inputs", "freeze-receipt", "out"):
        parser.add_argument("--" + name, type=Path, required=True)
    parser.add_argument("--source-commit", required=True)
    parser.add_argument("--experience-shards", type=Path)
    parser.add_argument("--project-base", default="/terrain-tile-demo/")
    args = parser.parse_args()
    if args.out.resolve().is_relative_to(args.candidate.resolve()):
        parser.error("gate output must be outside the immutable candidate")
    roles = parse_json((ROOT / "tools/release/candidate-gates.json").read_bytes())
    policy = parse_json((ROOT / "tools/release/candidate-policy.json").read_bytes())
    args.out.parent.mkdir(parents=True, exist_ok=True)
    diagnostics = args.out.parent / "details"
    diagnostics.mkdir()
    result = check_candidate(args.candidate, args.source_inputs, parse_json(args.freeze_receipt.read_bytes()),
        roles, policy, diagnostics, source_commit=args.source_commit, project_base=args.project_base,
        experience_shards=args.experience_shards)
    with args.out.open("xb") as stream:
        stream.write(canonical_bytes(result))


if __name__ == "__main__":
    main()
