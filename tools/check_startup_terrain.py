"""Check C13 coarse terrain bytes and, when provided, the site shell inventory."""
import argparse
import json
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "src"))

from tilepipe import config, hashing, terrain_startup  # noqa: E402


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, default=ROOT)
    parser.add_argument("--aoi", required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--generate", action="store_true")
    parser.add_argument("--site", type=Path)
    parser.add_argument("--dependency", action="append", default=[])
    args = parser.parse_args()
    if args.generate:
        terrain_startup.run(args.root, args.aoi)
    grid = config.build_dir(args.root, args.aoi) / "h_full.npy"
    descriptor = terrain_startup.validate_assets(
        config.dist_dir(args.root, args.aoi), args.aoi, hashing.sha256_file(grid),
    )
    result = {"descriptor": descriptor, "startup_assets_verified": True}
    if args.site:
        result["packaged_first_frame"] = terrain_startup.site_inventory(args.site, args.aoi, args.dependency)
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
    return 0 if result.get("packaged_first_frame", {}).get("within_limit", True) else 1


if __name__ == "__main__":
    sys.exit(main())
