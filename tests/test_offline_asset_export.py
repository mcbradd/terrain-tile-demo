"""Exercise the textured Blender export seam used by the offline scratch build."""

from pathlib import Path
import shutil
import subprocess

import pytest

from tilepipe import cli, offline
from tilepipe.validate.rules_meta import _ALL_INPUTS, _stage_root

ROOT = Path(__file__).resolve().parents[1]
ENTITY = "ent_generator_portable_a"


def test_offline_scratch_exports_the_textured_source(tmp_path, monkeypatch):
    blender = Path(cli.blender_exe())
    if not blender.is_file():
        pytest.skip("headless Blender is required to exercise the offline exporter")
    monkeypatch.delenv("PYTHONPATH", raising=False)
    origin, scratch = tmp_path / "origin", tmp_path / "scratch"
    origin.mkdir()
    scratch.mkdir()
    for name in ("src", "blender", "profiles", f"assets/entities/{ENTITY}"):
        shutil.copytree(ROOT / name, origin / name, ignore=shutil.ignore_patterns("__pycache__"))
    shutil.copyfile(ROOT / "entity_lods.toml", origin / "entity_lods.toml")
    _stage_root(origin, scratch, _ALL_INPUTS)
    asset = scratch / "assets" / "entities" / ENTITY
    exports = scratch / "checked-export"
    command = cli._blender_cmd(blender, scratch / "blender/scripts/export_blend.py",
                               "--blend", str(asset / f"{ENTITY}.blend"), "--profiles", str(scratch / "profiles"),
                               "--out-dir", str(exports))
    with offline.offline():
        run = subprocess.run(command, cwd=scratch, capture_output=True, text=True, encoding="utf-8", timeout=90)
    assert run.returncode == 0, run.stdout + run.stderr
    for output in (asset / "export").iterdir():
        assert (exports / output.name).read_bytes() == output.read_bytes()
