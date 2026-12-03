"""Run the native C05 checker as a bounded subprocess of the server trigger."""

import json
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "src"))
from tilepipe.asset_checks import AssetGate, validate_candidate
from tilepipe.cli import blender_exe


if __name__ == "__main__":
    result, _assets = validate_candidate(Path(sys.argv[1]), AssetGate(ROOT, Path(blender_exe()), timeout=40))
    print(json.dumps(result, sort_keys=True))
    raise SystemExit(0 if result["status"] == "PASS" else 1)
