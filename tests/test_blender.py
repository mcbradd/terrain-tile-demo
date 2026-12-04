"""WP11 Blender tests (SPEC 12.9): test_rules.py headless, the fixture matrix, the template, and the entities."""
import importlib.util
import hashlib
import json
import sys
from pathlib import Path

import pytest

from tilepipe.cli import blender_exe

ROOT = Path(__file__).resolve().parents[1]
BLENDER = Path(blender_exe())
pytestmark = pytest.mark.skipif(not BLENDER.exists(), reason="Blender 5.2 not installed")

_spec = importlib.util.spec_from_file_location("source_gate", ROOT / "blender" / "source_gate.py")
source_gate = importlib.util.module_from_spec(_spec)
sys.modules["source_gate"] = source_gate
_spec.loader.exec_module(source_gate)


@pytest.fixture(scope="module")
def gate():
    return source_gate.run(ROOT)


def test_blender_rules_script():
    assert source_gate.blender(ROOT, "test_rules.py") == 0, "see build/logs/entities.log"


def test_blender_fixture_matrix(gate):
    assert len(gate["fixtures"]) == 12
    for name, f in gate["fixtures"].items():
        assert f["actual"] == f["expected"], name
    assert gate["errors"] == []


def test_blender_entities_pass_applicable_ent_rules(gate):
    dispositions = json.loads((ROOT / "assets/entities/topology-dispositions.json").read_bytes())["entities"]
    for e in source_gate.ENTITIES:
        recs = [r for r in gate["records"] if r["scope"] == f"entity:{e}"]
        assert sorted(r["rule"] for r in recs) == [f"ENT-{i:02d}" for i in range(1, 16)]
        allowed = dispositions.get(e)
        expected = {}
        if allowed:
            source = ROOT / "assets" / "entities" / e / f"{e}.blend"
            assert hashlib.sha256(source.read_bytes()).hexdigest() == allowed["source_sha256"]
            assert allowed["rule"]["status"] == "SKIP" and any(allowed["boundary_edges_by_lod"])
            expected["ENT-15"] = "SKIP"
        assert {r["rule"]: r["status"] for r in recs if r["status"] != "PASS"} == expected
        if expected:
            assert "not manifold" in next(r["message"] for r in recs if r["rule"] == "ENT-15")
        for n in range(3):
            assert (ROOT / "assets" / "entities" / e / "export" / f"{e}_LOD{n}.glb").read_bytes()[:4] == b"glTF"


def test_blender_template_passes(tmp_path):
    template = ROOT / "assets" / "entities" / "_template" / "ent_template.blend"
    assert template.exists()
    out = tmp_path / "template.json"
    assert source_gate.blender(ROOT, "validate_blend.py", "--blend", str(template),
                               "--profiles", str(ROOT / "profiles"), "--out", str(out)) == 0


def test_blender_library_entities_and_thumbnails(gate, tmp_path):
    """D-25: four or more library entities, auto LODs within limits, and a deterministic headless thumbnail."""
    assert len(source_gate.ENTITIES) >= 7
    for e in source_gate.ENTITIES:
        assert (ROOT / "assets" / "entities" / e / "export" / f"{e}_thumb.png").read_bytes()[:8] == b"\x89PNG\r\n\x1a\n"
    e = "ent_fence_segment_a"
    blend = str(ROOT / "assets" / "entities" / e / f"{e}.blend")
    for i in (1, 2):
        assert source_gate.blender(ROOT, "export_blend.py", "--blend", blend, "--profiles", str(ROOT / "profiles"),
                                   "--out-dir", str(tmp_path / str(i))) == 0
    for f in sorted((tmp_path / "1").iterdir()):
        assert f.read_bytes() == (tmp_path / "2" / f.name).read_bytes(), f.name
        assert f.read_bytes() == (ROOT / "assets" / "entities" / e / "export" / f.name).read_bytes(), f.name
