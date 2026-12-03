"""Prepare the measured C01 records from one exact two-AOI startup capture."""
import argparse
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parents[2]
if __name__ == "__main__":
    sys.path[:0] = [str(ROOT), str(ROOT / "src")]

from tilepipe.evidence import canonical_bytes, parse_json
from tilepipe.release_startup import build_startup_observations


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("runtime", "freeze-receipt", "reference", "evidence-root", "scratch"):
        parser.add_argument("--" + name, type=Path, required=True)
    args = parser.parse_args()
    runtime = args.runtime.resolve()
    if any(path.resolve().is_relative_to(runtime) for path in (args.evidence_root, args.scratch)):
        parser.error("Write supplemental observations and scratch outside the immutable runtime")
    witness = parse_json(args.freeze_receipt.read_bytes())
    identity = {key: witness[key] for key in ("content_id", "source_sha", "content_manifest_sha256")}
    observations = build_startup_observations(runtime, args.evidence_root, args.scratch,
                                               **identity, reference=parse_json(args.reference.read_bytes()))
    output = args.evidence_root / "evidence" / "observations"
    output.mkdir(parents=True, exist_ok=True)
    for role, record in observations.items():
        with (output / f"{role}.json").open("xb") as stream:
            stream.write(canonical_bytes(record))


if __name__ == "__main__":
    main()
