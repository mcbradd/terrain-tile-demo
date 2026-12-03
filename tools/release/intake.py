"""Download only authenticated release inputs into a bounded Actions handoff."""

import argparse
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory
import sys

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "src"))
from tilepipe.release_archive import MIB, ReleaseError, digest_file, require_digest, unpack_transport
from tilepipe.release_github import (
    EVIDENCE_DRAFT, FREEZE_WORKFLOW, UNITY_DRAFT, GitHub, numeric_id, trusted_run, verified_dispatch, workflow_artifact,
)

FROZEN_TRANSPORT = {"frozen-runtime.zip": 1024 * MIB, "freeze-receipt.json": 2 * MIB,
                    "content-manifest.json": 2 * MIB, "portable-manifest.json": MIB}
MAX_FROZEN_WRAPPER = sum(FROZEN_TRANSPORT.values()) + MIB


def dispatch():
    return verified_dispatch(repository=os.environ.get("GITHUB_REPOSITORY"), ref=os.environ.get("GITHUB_REF"),
                             event_name=os.environ.get("GITHUB_EVENT_NAME"), event_sha=os.environ.get("GITHUB_SHA"),
                             requested_sha=os.environ.get("INPUT_SOURCE_SHA"))


def freeze_attestation(output: Path, receipt: Path, artifact_id, artifact_sha):
    from tilepipe.release_github import REPOSITORY

    value = {"schema": 1, "repository": REPOSITORY, "workflow": FREEZE_WORKFLOW, "source_sha": dispatch(),
             "run_id": numeric_id(os.environ["GITHUB_RUN_ID"]), "run_attempt": numeric_id(os.environ["GITHUB_RUN_ATTEMPT"]),
             "artifact_id": numeric_id(artifact_id), "artifact_sha256": require_digest(artifact_sha),
             "receipt_sha256": digest_file(receipt)}
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps(value, sort_keys=True) + "\n", encoding="utf-8")


def download_frozen(api, run_id, output: Path, *, manifest_sha):
    run_id = numeric_id(run_id)
    expected = trusted_run(api.json(f"actions/runs/{run_id}"), run_id, FREEZE_WORKFLOW, event="workflow_dispatch")
    artifacts = api.json(f"actions/runs/{run_id}/artifacts?per_page=100")
    artifact = workflow_artifact(artifacts, run_id, "frozen-runtime", MAX_FROZEN_WRAPPER)
    attestation = workflow_artifact(artifacts, run_id, "freeze-attestation", MIB)
    with TemporaryDirectory(dir=output.parent, prefix="trusted-artifact-") as t:
        temp = Path(t)
        wrapped = temp / "attest.zip"
        api.download_artifact(attestation, wrapped, MIB)
        unpack_transport(wrapped, temp / "attestation", {"freeze-attestation.json": MIB})
        actual = json.loads((temp / "attestation/freeze-attestation.json").read_bytes())
        from tilepipe.release_github import REPOSITORY

        fields = {"schema": 1, "repository": REPOSITORY, "workflow": FREEZE_WORKFLOW,
                  "source_sha": expected["source_sha"], "run_id": run_id, "run_attempt": expected["attempt"],
                  "artifact_id": artifact["id"], "artifact_sha256": artifact["sha256"]}
        if actual != {**fields, "receipt_sha256": require_digest(actual.get("receipt_sha256"))}:
            raise ReleaseError("downloaded frozen artifact does not match its trusted attestation")
        runtime_wrapper = temp / "runtime.zip"
        api.download_artifact(artifact, runtime_wrapper, MAX_FROZEN_WRAPPER)
        unpack_transport(runtime_wrapper, output, FROZEN_TRANSPORT)
        if (digest_file(output / "freeze-receipt.json") != actual["receipt_sha256"]
                or digest_file(output / "content-manifest.json") != require_digest(manifest_sha)):
            raise ReleaseError("frozen receipt or canonical content manifest changed")
    return expected


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=("unity", "finalize", "attest"))
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    source = dispatch()
    if args.command == "attest":
        freeze_attestation(args.out, Path("build/release/frozen/freeze-receipt.json"),
                           os.environ["FROZEN_ARTIFACT_ID"], os.environ["FROZEN_ARTIFACT_SHA256"])
    else:
        api = GitHub(os.environ.get("GH_TOKEN", ""))
        args.out.mkdir(parents=True)
        if args.command == "unity":
            api.download_draft(numeric_id(os.environ["INPUT_UNITY_DRAFT_ID"]), source, os.environ["INPUT_UNITY_SHA256"],
                               UNITY_DRAFT, args.out / "unity-input")
        else:
            verified = download_frozen(api, os.environ["INPUT_RUNTIME_RUN_ID"], args.out / "frozen",
                                       manifest_sha=os.environ["INPUT_RUNTIME_SHA256"])
            (args.out / "trusted-freeze.json").write_text(json.dumps(verified, sort_keys=True) + "\n", encoding="utf-8")
            api.download_draft(numeric_id(os.environ["INPUT_EVIDENCE_DRAFT_ID"]), source, os.environ["INPUT_EVIDENCE_SHA256"],
                               EVIDENCE_DRAFT, args.out / "supplement")
