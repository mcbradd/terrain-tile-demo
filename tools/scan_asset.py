"""Process the pinned ambientCG archive with the existing Blender export gate."""

import argparse
import hashlib
import json
import shutil
import sys
from pathlib import Path
from tempfile import TemporaryDirectory
from zipfile import ZipFile

ROOT = Path(__file__).resolve().parents[1]
ENTITY = "ent_scan_avocado_a"
PREFIX = "3DAvocado001_HQ-1K-PNG"
FILES = tuple(PREFIX + suffix for suffix in (".obj", ".mtl", "_Color.png", "_NormalGL.png", "_AmbientOcclusion.png"))
MAX_BYTES = 100 * 1024 * 1024
sys.path.insert(0, str(ROOT / "src"))
sys.path.insert(0, str(ROOT / "blender"))
from source_gate import blender
from tilepipe import offline


def extract_source(archive: Path, target: Path, source: dict) -> None:
    actual_bytes = archive.stat().st_size
    if actual_bytes > MAX_BYTES or actual_bytes != source["bytes"]:
        raise ValueError("scan archive size differs from the pinned acquisition")
    with archive.open("rb") as stream:
        digest = hashlib.file_digest(stream, "sha256").hexdigest()
    if digest != source["sha256"]:
        raise ValueError("scan archive SHA-256 differs from the pinned acquisition")
    with ZipFile(archive) as zipped:
        members = [zipped.getinfo(name) for name in FILES]
        if sum(member.file_size for member in members) > MAX_BYTES:
            raise ValueError("selected scan source exceeds the processing byte limit")
        for member in members:
            with zipped.open(member) as data, (target / member.filename).open("xb") as out:
                shutil.copyfileobj(data, out)
    print(f"Verified scan archive {archive.name} ({actual_bytes} bytes, SHA-256 {digest})")


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--archive", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    settings = ROOT / "assets" / "entities" / ENTITY / "asset.json"
    source = json.loads(settings.read_text(encoding="utf-8"))["provenance"]["source"]
    out = args.out.resolve()
    with offline.offline(), TemporaryDirectory() as directory:
        staged = Path(directory)
        extract_source(args.archive, staged, source)
        out.mkdir(parents=True, exist_ok=True)
        blend = out / f"{ENTITY}.blend"
        if blender(ROOT, "process_avocado.py", "--source", str(staged), "--out", str(blend)):
            return 1
        return blender(ROOT, "export_blend.py", "--blend", str(blend), "--profiles", str(ROOT / "profiles"),
                       "--out-dir", str(out / "export"))


if __name__ == "__main__":
    sys.exit(main())
