"""Encode captured clips; semantic, browser and visual gates remain independent."""
import argparse
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "src"))
from tilepipe.evidence import parse_json
from tilepipe.media_build import assemble

if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("plan", "candidate", "out"):
        parser.add_argument("--" + name, type=Path, required=True)
    args = parser.parse_args()
    result = assemble(parse_json(args.plan.read_bytes()), args.candidate, args.out)
    print(f'Encoded {result["duration_seconds"]:.3f}s walkthrough for {result["content_id"]}')
