"""Build and independently admit shaped cold-start observations for both AOIs."""
from datetime import datetime
from pathlib import Path
import subprocess

from tilepipe.evidence import build_observation, canonical_bytes, parse_json
from tilepipe.release_archive import ReleaseError, digest_file
from tilepipe.release_gate_evidence import artifact, native_record
from tilepipe.release_unity import AOIS

ROOT = Path(__file__).resolve().parents[2]
CHECKER = ROOT / "tools" / "release" / "check_startup.mjs"
STARTUP_EVIDENCE = "evidence/native/startup.json"
KIND = "frozen-startup-measurement"
BOUNDARY = "Cold navigation through the first usable terrain presentation"
UNITS = {"first_usable_ms": "ms", "feedback_ms": "ms", "transferred_bytes": "bytes"}


def _require(condition, message):
    if not condition:
        raise ReleaseError(message)


def _checked(candidate, evidence, scratch, *, content_id, source_sha, content_manifest_sha256, reference):
    scratch.mkdir(parents=True, exist_ok=True)
    plan = scratch / "startup-plan.json"
    with plan.open("xb") as file:
        file.write(canonical_bytes({"content_id": content_id, "source_sha": source_sha,
                                    "content_manifest_sha256": content_manifest_sha256, "reference": reference}))
    output = scratch / "startup-check.json"
    response = subprocess.run(["node", str(CHECKER), "--candidate", str(candidate.resolve()), "--raw", str(evidence.resolve()),
                               "--plan", str(plan.resolve()), "--out", str(output.resolve())],
                              cwd=ROOT, capture_output=True, timeout=45)
    proof = parse_json(output.read_bytes()) if output.exists() else {}
    _require(response.returncode == 0 and proof.get("status") == "pass",
             f"Shaped cold startup evidence failed: {proof.get('cases', response.stderr.decode(errors='replace')[-1400:])}")
    return proof


def _fields(proof, aoi, reference):
    case = proof["cases"][aoi]
    return {"aoi": aoi, "profile": proof["profile"], "workload_id": proof["workloadId"],
            "workload_hash": proof["workloadHash"], "checker_hash": proof["checkerHash"], "checker_version": "1",
            "environment": {"renderer": reference["renderer"], "device": reference["device"],
                            "browser": {"name": reference["browser"], "version": reference["browserVersion"]},
                            "viewport": {"width_px": 1920, "height_px": 1080, "dpr": 1},
                            "visibility": "visible", "refresh_hz": 60, "power_state": None, "gpu_timing": None},
            "measurement_scope": {"boundary": BOUNDARY, "active_surface_id": case["active_surface_id"]},
            "units": UNITS,
            "thresholds": {metric: {"op": "<=", "limit": limit} for metric, limit in proof["limits"].items()},
            "values": case["values"]}


def build_startup_observations(runtime, evidence_root, scratch, *, content_id, source_sha,
                               content_manifest_sha256, reference):
    path = artifact(evidence_root, STARTUP_EVIDENCE)
    proof = _checked(runtime, path, scratch, content_id=content_id, source_sha=source_sha,
                     content_manifest_sha256=content_manifest_sha256, reference=reference)
    ref = {"path": STARTUP_EVIDENCE, "sha256": digest_file(path)}
    return {f"w10-startup-{aoi}": build_observation({
        "schema": 1, "kind": "measured", "status": "pass", "content_id": content_id, "source_commit": source_sha,
        **_fields(proof, aoi, reference), "captured_utc": proof["cases"][aoi]["captured_utc"],
        "artifacts": [ref], "raw_samples": [ref],
    }) for aoi in AOIS}


def check_startup(candidate, observations, trusted_plan, scratch, *, content_id, source_sha,
                  content_manifest_sha256, reference):
    for aoi in AOIS:
        role = f"w10-startup-{aoi}"
        native_record(candidate, observations, trusted_plan, role, STARTUP_EVIDENCE, KIND,
                      content_id=content_id, source_sha=source_sha)
        record = observations[role]["record"]
        _require(any(row["path"] == STARTUP_EVIDENCE for row in record["raw_samples"]),
                 "Each startup observation must bind the same complete raw trace")
    path = artifact(candidate, STARTUP_EVIDENCE)
    proof = _checked(candidate, path, scratch, content_id=content_id, source_sha=source_sha,
                     content_manifest_sha256=content_manifest_sha256, reference=reference)
    for aoi in AOIS:
        record = observations[f"w10-startup-{aoi}"]["record"]
        expected = _fields(proof, aoi, reference)
        _require(all(record[key] == value for key, value in expected.items()) and
                 datetime.fromisoformat(record["captured_utc"]) ==
                 datetime.fromisoformat(proof["cases"][aoi]["captured_utc"]),
                 f"Published startup observation does not match the recomputed trace for {aoi}")
    return proof
