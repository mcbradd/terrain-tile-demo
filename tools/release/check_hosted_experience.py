"""Join independently executed, same-attempt browser checks for one candidate."""

import os
from pathlib import Path
import re
import shutil
import subprocess

from tilepipe.evidence import canonical_bytes, manifest_id, parse_json
from tilepipe.release_archive import ReleaseError, digest_file
from tilepipe.release_experience import BROWSERS, MATRIX, ROOT, verify_experience
from tilepipe.release_github import numeric_id


def check_hosted_experience(candidate, shards, scratch, *, content_id, source_sha,
                            content_manifest_sha256, browser_versions, finalization_source_sha):
    """Require all browser receipts and apply the existing full-matrix verifier."""
    release = candidate / "release-manifest.json"
    release_digest = digest_file(release)
    binding = {
        "schema": 1,
        "kind": "candidate-experience-shard",
        "workflow_run_id": numeric_id(os.environ.get("GITHUB_RUN_ID")),
        "workflow_run_attempt": numeric_id(os.environ.get("GITHUB_RUN_ATTEMPT")),
        "finalization_source_sha": finalization_source_sha,
        "content_id": content_id,
        "content_manifest_sha256": content_manifest_sha256,
        "release_manifest_sha256": release_digest,
        "release_id": manifest_id(parse_json(release.read_bytes())),
    }
    listing = subprocess.run(["node", str(MATRIX), "--mode", "candidate", "--list"],
                             cwd=ROOT, capture_output=True, check=True, timeout=30)
    plan = parse_json(listing.stdout)
    output = scratch / "matrix"
    output.mkdir()
    expected_bytes = None
    summary = None
    rows = []
    if {path.name for path in shards.iterdir()} != set(BROWSERS):
        raise ReleaseError("Hosted G5 requires exactly one shard for each stable browser")
    for browser in BROWSERS:
        shard = shards / browser
        if parse_json((shard / "binding.json").read_bytes()) != {**binding, "browser": browser}:
            raise ReleaseError(f"Hosted G5 {browser} shard identifies a different candidate or attempt")
        matrix = shard / "matrix"
        expected = (matrix / "expected.json").read_bytes()
        if expected_bytes is None:
            expected_bytes = expected
        elif expected != expected_bytes:
            raise ReleaseError("Hosted G5 shards disagree on the full expected inventory")
        observed = parse_json((matrix / "summary.json").read_bytes())
        shard_cases = observed.pop("cases", [])
        planned = {case["id"] for case in plan["cases"] if case["browser"] == browser}
        if (observed.pop("browserShard", None) != browser
                or observed.pop("releaseManifestSha256", None) != release_digest
                or observed.get("accepted") is not True
                or observed.get("missing") != [] or observed.get("failures") != []
                or observed.pop("expected", None) != len(planned)
                or observed.pop("recorded", None) != len(planned)
                or len(shard_cases) != len(planned)
                or {row.get("id") for row in shard_cases} != planned):
            raise ReleaseError(f"Hosted G5 {browser} shard failed or omitted planned cases")
        if summary is None:
            summary = observed
        elif summary != observed:
            raise ReleaseError("Hosted G5 shards disagree on matrix summary identity")
        for row in shard_cases:
            identifier = row["id"]
            if not re.fullmatch(r"W10E\.3:[A-Za-z0-9.:-]+", identifier):
                raise ReleaseError("Hosted G5 case identifier is invalid")
            filename = identifier.replace(":", "-") + ".json"
            receipt = matrix / filename
            if row.get("file") != filename or row.get("sha256") != digest_file(receipt):
                raise ReleaseError(f"Hosted G5 receipt digest differs for {identifier}")
            case = parse_json(receipt.read_bytes())
            if case.get("browserShard") != browser or case.get("releaseManifestSha256") != release_digest:
                raise ReleaseError(f"Hosted G5 receipt binding differs for {identifier}")
            shutil.copyfile(receipt, output / filename)
            rows.append(row)
    (output / "expected.json").write_bytes(expected_bytes)
    (output / "summary.json").write_bytes(canonical_bytes(
        {**summary, "expected": len(rows), "recorded": len(rows), "cases": rows}))
    return verify_experience(output, plan, content_id=content_id, source_sha=source_sha,
                             content_manifest_sha256=content_manifest_sha256,
                             browser_versions=browser_versions)
