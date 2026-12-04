"""Produce public asset workflow data from actual local lifecycle and P4 recordings."""

import argparse
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "src"))
from tilepipe.public_asset_evidence import prepare_public_inputs


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--lifecycle", type=Path, required=True)
    parser.add_argument("--perforce", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--retain-history", type=Path, help="Preserve exact generator revisions from this evidence tree")
    args = parser.parse_args()
    prepare_public_inputs(args.lifecycle, args.perforce, args.out, retained=args.retain_history)
