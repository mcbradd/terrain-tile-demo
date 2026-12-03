"""Execute and verify the exact assembled candidate UI matrix."""
from hashlib import sha256
import json
from pathlib import Path
import re
import subprocess

from tilepipe.evidence import canonical_bytes, parse_json
from tilepipe.release_archive import ReleaseError, digest_file, require_digest
from tilepipe.release_gate_evidence import native_record

ROOT = Path(__file__).resolve().parents[2]
MATRIX = ROOT / "tests" / "experience_check.mjs"
BROWSERS = ("chrome", "edge", "firefox")
TEMPORAL = {"T06", "T10", "P01"}
FROZEN_TASKS = ("T01", "T03", "T06", "T11")
FROZEN_ROLE = "w10-candidate-tasks"
FROZEN_RECEIPT = "evidence/samples/experience/frozen-runtime-tasks.json"
FROZEN_KIND = "frozen-runtime-task-matrix"


def _check(condition, message):
    if not condition:
        raise ReleaseError(message)


def _frozen_plan():
    return {"schema": 1, "phase": "frozen-runtime", "story": "W10E.3",
            "cases": [{"id": f"W10E.3:{code}:{browser}", "browser": browser, "idCode": code}
                      for browser in BROWSERS for code in FROZEN_TASKS]}


def _verify_case(record, planned, binding, expected_sha, version):
    _check(all(record.get(key) == value for key, value in {**planned, **binding}.items())
           and record.get("expectedManifestSha256") == expected_sha and record.get("browserVersion") == version
           and record.get("status") == "pass" and record.get("issues") == [],
           "Experience case outcome, browser or frozen renderer identity differs")
    steps = record.get("steps")
    _check(isinstance(steps, list) and steps and all(isinstance(step, str) and step.strip() for step in steps)
           and type(record.get("elapsedMs")) is int and record["elapsedMs"] >= 0, "Experience case execution record is incomplete")


def verify_experience(directory: Path, plan: dict, *, content_id, source_sha, content_manifest_sha256,
                      browser_versions, phase="candidate") -> dict:
    expected_path = directory / "expected.json"
    expected_sha = digest_file(expected_path)
    expected = parse_json(expected_path.read_bytes())
    summary = parse_json((directory / "summary.json").read_bytes())
    binding = {"contentId": content_id, "sourceCommit": source_sha, "contentManifestSha256": content_manifest_sha256}
    frozen_only = phase == "frozen-runtime"
    phase = {"schema": 1, "phase": phase, "story": "W10E.3"}
    _check(browser_versions.keys() == set(BROWSERS) and all(
        isinstance(value, str) and re.fullmatch(r"\d+(?:\.\d+)+", value) for value in browser_versions.values()),
        "G5 expected stable browser versions differ")
    _check(plan.keys() == {*phase, "cases"} and all(plan[key] == value for key, value in phase.items())
           and isinstance(plan["cases"], list) and plan["cases"], "G5 checked case plan is invalid")
    _check(expected == {**plan, **binding, "browserVersions": browser_versions},
           "G5 frozen identity, browser inventory or exact case matrix differs")
    planned = {}
    for row in plan["cases"]:
        identifier = row.get("id", "")
        _check(re.fullmatch(r"W10E\.3:[A-Za-z0-9.:-]+", identifier) and identifier not in planned
               and row.get("browser") in BROWSERS, "G5 planned case identity is invalid or duplicated")
        planned[identifier] = row
    required = {"T" + f"{index:02d}" for index in range(1, 16)} | {"P" + f"{index:02d}" for index in range(1, 7)}
    if frozen_only:
        _check(plan == _frozen_plan(), "Frozen-runtime task subset differs")
    else:
        _check(all(required <= {row["idCode"] for row in planned.values() if row["browser"] == browser}
                   for browser in BROWSERS), "G5 omits a browser task or transition")
    _check(summary.get("candidateContentId") == content_id
           and summary.get("contentManifestSha256") == content_manifest_sha256
           and summary.get("sourceCommit") == source_sha and summary.get("browserVersions") == browser_versions
           and all(summary.get(key) == value for key, value in phase.items())
           and summary.get("expectedManifestSha256") == expected_sha and summary.get("accepted") is True
           and summary.get("missing") == summary.get("failures") == []
           and summary.get("expected") == summary.get("recorded") == len(planned),
           "G5 aggregate is incomplete or identifies different frozen bytes")
    rows = summary.get("cases")
    _check(isinstance(rows, list) and len(rows) == len(planned), "G5 aggregate misses case receipt files")
    seen = set()
    temporal = set()
    for row in rows:
        identifier = row.get("id")
        _check(identifier in planned and identifier not in seen, "G5 case is unplanned or duplicate")
        seen.add(identifier)
        expected_row = planned[identifier]
        browser = expected_row["browser"]
        version = browser_versions[browser]
        file = identifier.replace(":", "-") + ".json"
        path = directory / file
        _check(row == {"id": identifier, "browser": browser, "browserVersion": version,
                       "file": file, "sha256": digest_file(path)}, "G5 browser or case receipt digest differs")
        record = parse_json(path.read_bytes())
        _verify_case(record, expected_row, binding, expected_sha, version)
        if expected_row["idCode"] in TEMPORAL:
            temporal.add((browser, expected_row["idCode"]))
    _check(seen == planned.keys(), "G5 case receipt set differs from expected matrix")
    if not frozen_only:
        _check(temporal == {(browser, case) for browser in BROWSERS for case in TEMPORAL},
               "G4 temporal or streaming candidate steps are incomplete")
    scopes = {"frozen_runtime_tasks": "pass"} if frozen_only else {"ui": "pass", "temporal_streaming": "pass"}
    return {"schema": 1, "status": "pass", "content_id": content_id, "source_sha": source_sha,
            "content_manifest_sha256": content_manifest_sha256, "expected_manifest_sha256": expected_sha,
            "browser_versions": browser_versions, "case_count": len(planned), "scopes": scopes}


def _run_experience(candidate: Path, viewer_base: str, scratch: Path, *, content_id, source_sha,
                    content_manifest_sha256, browser_versions, phase) -> dict:
    require_digest(content_id)
    require_digest(content_manifest_sha256)
    _check(isinstance(source_sha, str) and re.fullmatch(r"[a-f0-9]{40}", source_sha), "G5 source SHA is invalid")
    _check(not scratch.resolve().is_relative_to(candidate.resolve()), "Experience scratch belongs outside the candidate")
    scratch.mkdir(parents=True,exist_ok=True)
    version_path = scratch / "browser-versions.json"
    with version_path.open("xb") as version_file:
        version_file.write(canonical_bytes(browser_versions))
    listing = subprocess.run(["node", str(MATRIX), "--mode", phase, "--list"], cwd=ROOT, capture_output=True, check=True, timeout=30)
    plan = parse_json(listing.stdout)
    output = scratch / "matrix"
    logfile = scratch / "run.log"
    try:
        with logfile.open("xb") as log:
            args = ["node", str(MATRIX), "--mode", phase, "--candidate", str(candidate.resolve()),
                    "--base-url", viewer_base, "--content-manifest-sha256", content_manifest_sha256,
                    "--browser-versions", str(version_path.resolve()), "--out", str(output.resolve())]
            if phase == "frozen-runtime":
                args += ["--source-sha", source_sha]
            result = subprocess.run(args, cwd=ROOT, stdout=log, stderr=subprocess.STDOUT,
                                    timeout=210 if phase == "frozen-runtime" else 1800)
    except subprocess.TimeoutExpired as error:
        raise ReleaseError(f"G5 browser matrix timed out. See {logfile}") from error
    _check(result.returncode == 0, f"G5 browser matrix failed. See {logfile}")
    try:
        return verify_experience(output, plan, content_id=content_id, source_sha=source_sha,
                                 content_manifest_sha256=content_manifest_sha256, browser_versions=browser_versions, phase=phase)
    except (OSError, TypeError, ValueError, KeyError) as error:
        raise ReleaseError("G5 candidate browser matrix receipts are malformed or absent") from error


def check_experience(candidate: Path, viewer_base: str, scratch: Path, *, content_id, source_sha,
                     content_manifest_sha256, browser_versions) -> dict:
    return _run_experience(candidate, viewer_base, scratch, content_id=content_id, source_sha=source_sha,
                           content_manifest_sha256=content_manifest_sha256, browser_versions=browser_versions,
                           phase="candidate")


def prepare_frozen_task_proof(runtime: Path, viewer_base: str, scratch: Path, *, content_id, source_sha,
                              content_manifest_sha256, browser_versions) -> dict:
    verified = _run_experience(runtime, viewer_base, scratch, content_id=content_id, source_sha=source_sha,
                               content_manifest_sha256=content_manifest_sha256, browser_versions=browser_versions,
                               phase="frozen-runtime")
    cases = []
    for case in _frozen_plan()["cases"]:
        path = scratch / "matrix" / (case["id"].replace(":", "-") + ".json")
        record = parse_json(path.read_bytes())
        cases.append({"sha256": sha256(canonical_bytes(record)).hexdigest(), "record": record})
    return {"schema": 1, "kind": FROZEN_KIND, "content_id": content_id, "source_sha": source_sha,
            "scope": "observed frozen-runtime tasks, before supplemental evidence or release verification",
            "content_manifest_sha256": content_manifest_sha256,
            "expected_manifest_sha256": verified["expected_manifest_sha256"],
            "browser_versions": browser_versions, "cases": cases}


def verify_frozen_task_proof(proof, *, content_id, source_sha, content_manifest_sha256, browser_versions):
    binding = {"contentId": content_id, "contentManifestSha256": content_manifest_sha256, "sourceCommit": source_sha}
    plan = _frozen_plan()
    versions = dict(sorted(browser_versions.items()))
    manifest = {**plan, **binding, "browserVersions": versions}
    # Exact JSON.stringify(..., null, 2) bytes used by the frozen runner.
    expected_sha = sha256((json.dumps(manifest, indent=2, ensure_ascii=False) + "\n").encode()).hexdigest()
    _check(proof.get("schema") == 1 and proof.get("kind") == FROZEN_KIND and proof.get("content_id") == content_id
           and proof.get("source_sha") == source_sha and proof.get("content_manifest_sha256") == content_manifest_sha256
           and proof.get("browser_versions") == versions and proof.get("expected_manifest_sha256") == expected_sha
           and proof.get("scope") == "observed frozen-runtime tasks, before supplemental evidence or release verification",
           "Frozen-runtime task proof has the wrong identity or scope")
    cases = proof.get("cases")
    _check(isinstance(cases, list) and len(cases) == len(plan["cases"]), "Frozen-runtime task proof is incomplete")
    for row, expected in zip(cases, plan["cases"], strict=True):
        _check(isinstance(row, dict) and isinstance(row.get("record"), dict)
               and row.get("sha256") == sha256(canonical_bytes(row["record"])).hexdigest(),
               "Frozen-runtime case digest differs")
        _verify_case(row["record"], expected, binding, expected_sha, versions[expected["browser"]])
    return {"status": "pass", "kind": FROZEN_KIND, "content_id": content_id, "case_count": len(cases)}


def check_frozen_task_observation(candidate, observation, requirement, *, content_id, source_sha,
                                  content_manifest_sha256, browser_versions):
    proof, _ = native_record(candidate, {FROZEN_ROLE: observation}, {FROZEN_ROLE: requirement}, FROZEN_ROLE,
                             FROZEN_RECEIPT, FROZEN_KIND, content_id=content_id, source_sha=source_sha)
    return verify_frozen_task_proof(proof, content_id=content_id, source_sha=source_sha,
                                    content_manifest_sha256=content_manifest_sha256, browser_versions=browser_versions)
