"""Capture the frozen-runtime task receipt used by opening/evidence captions."""
import argparse
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parents[2]
if __name__ == "__main__":
    sys.path[:0] = [str(ROOT), str(ROOT / "src")]

from tilepipe.evidence import canonical_bytes, parse_json
from tilepipe.release_archive import ReleaseError, digest_file, tree_files
from tilepipe.release_experience import prepare_frozen_task_proof, verify_frozen_task_proof
from tilepipe.release_server import candidate_server


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("runtime", "freeze-receipt", "browser-versions", "out", "scratch"):
        parser.add_argument("--" + name, type=Path, required=True)
    options = parser.parse_args()
    runtime = options.runtime.resolve()
    output = options.out.resolve()
    scratch = options.scratch.resolve()
    if output.is_relative_to(runtime) or scratch.is_relative_to(runtime):
        parser.error("Evidence and scratch must be written outside the frozen runtime")
    witness = parse_json(options.freeze_receipt.read_bytes())
    before = tree_files(runtime)
    if (witness.get("kind") != "frozen-runtime" or witness.get("schema") != 1
            or before != witness.get("runtime_files")
            or digest_file(runtime / "content-manifest.json") != witness.get("content_manifest_sha256")):
        raise ReleaseError("The restored directory differs from the authenticated freeze receipt")

    if any(row["path"] == "release-info.json" or row["path"].startswith(("media/", "status/"))
           for row in before):
        raise ReleaseError("The frozen task producer requires the runtime before supplemental assembly")

    with candidate_server(runtime, "/terrain-tile-demo/") as base:
        args = {key: witness[key] for key in ("content_id", "source_sha", "content_manifest_sha256")}
        args["browser_versions"] = parse_json(options.browser_versions.read_bytes())
        proof = prepare_frozen_task_proof(runtime, base, scratch, **args)
        verify_frozen_task_proof(proof, **args)
    if tree_files(runtime) != before:
        raise ReleaseError("Frozen runtime bytes changed during browser tasks")
    output.parent.mkdir(parents=True, exist_ok=True)
    with output.open("xb") as file:
        file.write(canonical_bytes(proof))


if __name__ == "__main__":
    main()
