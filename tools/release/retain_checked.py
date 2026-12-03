"""Download and verify the exact terminal candidate for the authenticated publisher."""

import argparse
import os
from pathlib import Path
import sys
from tempfile import TemporaryDirectory

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "src"))
from tilepipe.evidence import canonical_bytes
from tilepipe.release_archive import MIB, ReleaseError, digest_file, unpack_transport
from tilepipe.release_build import MAX_EVIDENCE_BYTES, MAX_RUNTIME_BYTES, verify_candidate_archive
from tilepipe.release_github import FINALIZE_WORKFLOW, GitHub, exact_sha, numeric_id, trusted_run, workflow_artifact

TRANSPORT = {"checked-pages-candidate.zip": MAX_RUNTIME_BYTES + MAX_EVIDENCE_BYTES,
             "candidate-receipt.json": 2 * MIB}
MAX_WRAPPER = sum(TRANSPORT.values()) + MIB


def retain(api, run_id: int, source: str, output: Path):
    if output.exists():
        raise ReleaseError("choose a new directory for the retained checked candidate")
    expected = trusted_run(api.json(f"actions/runs/{run_id}"), run_id, FINALIZE_WORKFLOW, event="workflow_dispatch")
    if expected["source_sha"] != exact_sha(source):
        raise ReleaseError("checked candidate belongs to a different source commit")
    inventory = api.json(f"actions/runs/{run_id}/artifacts?per_page=100")
    artifacts = workflow_artifact(inventory, run_id, "checked-pages-candidate", MAX_WRAPPER)
    output.mkdir()
    with TemporaryDirectory(dir=output, prefix="trusted-candidate-") as temp:
        wrapper = Path(temp) / "artifact.zip"
        api.download_artifact(artifacts, wrapper, MAX_WRAPPER)
        unpack_transport(wrapper, output / "candidate", TRANSPORT)
    receipt = verify_candidate_archive(output / "candidate", output / "site", trusted_finalize=expected)
    retained = {
        "schema": 1, "contentId": receipt["content_id"], "releaseId": receipt["release_id"],
        "sourceCommit": source, "candidateSha256": receipt["archive_sha256"], "runId": run_id,
        "artifactId": artifacts["id"], "artifactSha256": artifacts["sha256"],
        "receiptSha256": digest_file(output / "candidate/candidate-receipt.json"),
    }
    (output / "retention.json").write_bytes(canonical_bytes(retained))
    return retained


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--run", required=True)
    parser.add_argument("--source", required=True)
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    result = retain(GitHub(os.environ.get("GH_TOKEN", "")), numeric_id(args.run), args.source, args.out)
    print(f'Checked release {result["releaseId"]}')
