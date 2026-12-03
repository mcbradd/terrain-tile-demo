from hashlib import sha256
import json
from pathlib import Path

import pytest

from tilepipe.evidence import canonical_bytes, parse_json
from tilepipe.release_archive import ReleaseError, digest_file
from tilepipe.release_experience import (
    BROWSERS, FROZEN_KIND, _frozen_plan, verify_experience, verify_frozen_task_proof,
)

IDENTITY = {"content_id": "a" * 64, "source_sha": "b" * 40, "content_manifest_sha256": "c" * 64}
BINDING = {"contentId": IDENTITY["content_id"], "sourceCommit": IDENTITY["source_sha"],
           "contentManifestSha256": IDENTITY["content_manifest_sha256"]}
VERSIONS = {browser: f"161.0.{index}" for index, browser in enumerate(BROWSERS)}
PHASE = {"schema": 1, "phase": "candidate", "story": "W10E.3"}


def write(path: Path, value):
    path.write_bytes(canonical_bytes(value))


@pytest.fixture
def matrix(tmp_path):
    codes = [*(f"T{i:02d}" for i in range(1, 16)), *(f"P{i:02d}" for i in range(1, 7)), "L01"]
    plan = {**PHASE, "cases": [{"id": f"W10E.3:{code}:{browser}", "idCode": code, "browser": browser}
                              for browser in BROWSERS for code in codes]}
    expected = tmp_path / "expected.json"
    write(expected, {**plan, **BINDING, "browserVersions": VERSIONS})
    expected_sha = digest_file(expected)
    cases = []
    for row in plan["cases"]:
        case = row["id"].replace(":", "-") + ".json"
        version = VERSIONS[row["browser"]]
        path = tmp_path / case
        write(path, {**row, **BINDING, "expectedManifestSha256": expected_sha, "browserVersion": version,
                     "status": "pass", "steps": ["Fixture exercises the verified case contract"],
                     "elapsedMs": 38, "issues": []})
        cases.append({"id": row["id"], "file": case, "browser": row["browser"],
                      "browserVersion": version, "sha256": digest_file(path)})
    write(tmp_path / "summary.json", {**PHASE, "candidateContentId": BINDING["contentId"],
          "contentManifestSha256": BINDING["contentManifestSha256"], "sourceCommit": BINDING["sourceCommit"],
          "browserVersions": VERSIONS, "expectedManifestSha256": expected_sha, "expected": len(cases),
          "recorded": len(cases), "accepted": True, "missing": [], "failures": [], "cases": cases})
    return tmp_path, plan


def test_experience_receipts_verify_identity_and_complete_temporal_scope(matrix):
    result = verify_experience(*matrix, **IDENTITY, browser_versions=VERSIONS)
    assert result["case_count"] == len(matrix[1]["cases"])
    assert result["scopes"] == {"ui": "pass", "temporal_streaming": "pass"}


@pytest.mark.parametrize("failure", ["duplicate", "omitted", "wrong-content", "wrong-version", "timed-out", "receipt-digest"])
def test_summary_cannot_certify_wrong_or_incomplete_case_receipts(matrix, failure):
    directory, _ = matrix
    summary_file = directory / "summary.json"
    summary = parse_json(summary_file.read_bytes())
    first = summary["cases"][0]
    receipt = directory / first["file"]
    record = parse_json(receipt.read_bytes())
    if failure == "duplicate":
        summary["cases"][-1] = first
    elif failure == "omitted":
        summary["cases"].pop()
    elif failure == "wrong-content":
        record["contentId"] = "d" * 64
    elif failure == "wrong-version":
        record["browserVersion"] = "160.9"
    elif failure == "timed-out":
        record["status"] = "timeout"
    else:
        receipt.write_bytes(receipt.read_bytes() + b" ")
    if failure in {"wrong-content", "wrong-version", "timed-out"}:
        write(receipt, record)
        first["sha256"] = digest_file(receipt)
    write(summary_file, summary)
    with pytest.raises(ReleaseError):
        verify_experience(*matrix, **IDENTITY, browser_versions=VERSIONS)


def test_frozen_subset_rechecks_case_digests_and_cannot_promote_to_full_g5():
    binding = {"contentId": IDENTITY["content_id"], "contentManifestSha256": IDENTITY["content_manifest_sha256"],
               "sourceCommit": IDENTITY["source_sha"]}
    plan = _frozen_plan()
    expected = {**plan, **binding, "browserVersions": VERSIONS}
    expected_sha = sha256((json.dumps(expected, indent=2, ensure_ascii=False) + "\n").encode()).hexdigest()
    cases = []
    for row in plan["cases"]:
        record = {**row, **binding, "expectedManifestSha256": expected_sha, "browserVersion": VERSIONS[row["browser"]],
                  "status": "pass", "steps": ["Frozen fixture case"], "issues": [], "elapsedMs": 1}
        cases.append({"record": record, "sha256": sha256(canonical_bytes(record)).hexdigest()})
    proof = {"schema": 1, "kind": FROZEN_KIND, **IDENTITY, "browser_versions": VERSIONS,
             "expected_manifest_sha256": expected_sha, "cases": cases,
             "scope": "observed frozen-runtime tasks, before supplemental evidence or release verification"}
    assert verify_frozen_task_proof(proof, **IDENTITY, browser_versions=VERSIONS)["case_count"] == 12
    with pytest.raises(ReleaseError):
        verify_frozen_task_proof({**proof, "scope": "G5 passed"}, **IDENTITY, browser_versions=VERSIONS)
    cases[0]["record"]["browserVersion"] = "161.0.9"
    cases[0]["sha256"] = sha256(canonical_bytes(cases[0]["record"])).hexdigest()
    with pytest.raises(ReleaseError):
        verify_frozen_task_proof(proof, **IDENTITY, browser_versions=VERSIONS)
