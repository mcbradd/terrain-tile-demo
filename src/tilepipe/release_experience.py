"""Execute and verify the exact assembled candidate UI matrix."""
from pathlib import Path
import re
import subprocess

from tilepipe.evidence import canonical_bytes, parse_json
from tilepipe.release_archive import ReleaseError, digest_file, require_digest

ROOT = Path(__file__).resolve().parents[2]
MATRIX = ROOT / "tests" / "experience_check.mjs"
BROWSERS = ("chrome", "edge", "firefox")
TEMPORAL = {"T06", "T10", "P01"}


def _check(condition, message):
    if not condition:
        raise ReleaseError(message)


def verify_experience(directory: Path, plan: dict, *, content_id, source_sha, content_manifest_sha256,
                      browser_versions) -> dict:
    expected_path = directory / "expected.json"
    expected_sha = digest_file(expected_path)
    expected = parse_json(expected_path.read_bytes())
    summary = parse_json((directory / "summary.json").read_bytes())
    binding = {"contentId": content_id, "sourceCommit": source_sha, "contentManifestSha256": content_manifest_sha256}
    phase = {"schema": 1, "phase": "candidate", "story": "W10E.3"}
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
        _check(all(record.get(key) == value for key, value in {**expected_row, **binding}.items())
               and record.get("expectedManifestSha256") == expected_sha and record.get("browserVersion") == version
               and record.get("status") == "pass" and record.get("issues") == [],
               "G5 case outcome, browser or frozen renderer binding differs")
        steps = record.get("steps")
        _check(isinstance(steps, list) and steps and all(isinstance(step, str) and step.strip() for step in steps)
               and type(record.get("elapsedMs")) is int and record["elapsedMs"] >= 0, "G5 case execution record is incomplete")
        if expected_row["idCode"] in TEMPORAL:
            temporal.add((browser, expected_row["idCode"]))
    _check(seen == planned.keys(), "G5 case receipt set differs from expected matrix")
    _check(temporal == {(browser, case) for browser in BROWSERS for case in TEMPORAL},
           "G4 temporal or streaming candidate steps are incomplete")
    return {"schema": 1, "status": "pass", "content_id": content_id, "source_sha": source_sha,
            "content_manifest_sha256": content_manifest_sha256, "expected_manifest_sha256": expected_sha,
            "browser_versions": browser_versions, "case_count": len(planned), "scopes": {"ui": "pass", "temporal_streaming": "pass"}}


def check_experience(candidate: Path, viewer_base: str, scratch: Path, *, content_id, source_sha,
                     content_manifest_sha256, browser_versions) -> dict:
    require_digest(content_id)
    require_digest(content_manifest_sha256)
    _check(isinstance(source_sha, str) and re.fullmatch(r"[a-f0-9]{40}", source_sha), "G5 source SHA is invalid")
    _check(not scratch.resolve().is_relative_to(candidate.resolve()), "Experience scratch belongs outside the candidate")
    scratch.mkdir(parents=True,exist_ok=True)
    version_path = scratch / "browser-versions.json"
    with version_path.open("xb") as version_file:
        version_file.write(canonical_bytes(browser_versions))
    listing = subprocess.run(["node", str(MATRIX), "--list"], cwd=ROOT, capture_output=True, check=True, timeout=30)
    plan = parse_json(listing.stdout)
    output = scratch / "matrix"
    logfile = scratch / "run.log"
    try:
        with logfile.open("xb") as log:
            result = subprocess.run(["node", str(MATRIX), "--candidate", str(candidate.resolve()),
                                     "--base-url", viewer_base, "--content-manifest-sha256", content_manifest_sha256,
                                     "--browser-versions", str(version_path.resolve()), "--out", str(output.resolve())],
                                    cwd=ROOT, stdout=log, stderr=subprocess.STDOUT, timeout=1800)
    except subprocess.TimeoutExpired as error:
        raise ReleaseError(f"G5 browser matrix timed out. See {logfile}") from error
    _check(result.returncode == 0, f"G5 browser matrix failed. See {logfile}")
    try:
        return verify_experience(output, plan, content_id=content_id, source_sha=source_sha,
                                 content_manifest_sha256=content_manifest_sha256, browser_versions=browser_versions)
    except (OSError, TypeError, ValueError, KeyError) as error:
        raise ReleaseError("G5 candidate browser matrix receipts are malformed or absent") from error
