"""Entity library (DECISIONS D-25): LOD error metric, ENTD-07, ENTD-08, library.json, and the catalog page."""
import json
import re
import shutil
from pathlib import Path

import numpy as np
import pytest

from tilepipe import config, glb, library
from tilepipe.validate import rules_entd  # noqa: F401  (registers ENTD-07 and ENTD-08)
from tilepipe.validate.registry import RULES, Context

ROOT = Path(__file__).resolve().parents[1]
ENT = "ent_test_box_a"
SCOPE = f"entity:{ENT}"
CUBE = np.array([[x, y, z] for y in (0.0, 1.0) for z in (-0.5, 0.5) for x in (-0.5, 0.5)], dtype=np.float32)
CUBE_IDX = np.array([0, 1, 3, 0, 3, 2, 4, 6, 7, 4, 7, 5, 0, 4, 5, 0, 5, 1, 2, 3, 7, 2, 7, 6, 0, 2, 6, 0, 6, 4,
                     1, 5, 7, 1, 7, 3], dtype=np.uint16)


@pytest.fixture
def root(tmp_path) -> Path:
    shutil.copy2(ROOT / "entity_lods.toml", tmp_path / "entity_lods.toml")
    shutil.copytree(ROOT / "profiles", tmp_path / "profiles")
    return tmp_path


def write_entity(root: Path, lod2_scale: float = 1.0, thumb: bytes | None = b"\x89PNG thumb") -> Path:
    """A 1 m cube entity; LOD 2 is the cube scaled by `lod2_scale` about its base center."""
    d = root / "dist" / "entities" / ENT
    d.mkdir(parents=True, exist_ok=True)
    lods = []
    for n in range(3):
        f = d / f"{ENT}_LOD{n}.glb"
        glb.write_glb(f, CUBE * (lod2_scale if n == 2 else 1.0), CUBE_IDX)
        lods.append({"n": n, "file": f.name, "tris": 12, "sha256": "0" * 64})
    doc = {"id": ENT, "class": "box", "bbox_m": {"min": CUBE.min(axis=0).tolist(), "max": CUBE.max(axis=0).tolist()},
           "lods": lods}
    (d / "entity.json").write_text(json.dumps(doc), encoding="utf-8")
    if thumb is not None:
        (d / f"{ENT}_thumb.png").write_bytes(thumb)
    return d


def ctx(root: Path) -> Context:
    return Context(root=root, aoi="x", profiles=config.load_profiles(root), entity_lods=config.load_entity_lods(root),
                   options={})


def check(rid: str, root: Path):
    r = RULES[rid].check(ctx(root), SCOPE)
    assert r.message.startswith(f"{rid} {r.status} {SCOPE}: measured "), r.message
    return r


# ---------------------------------------------------------------- error metric

def test_lod_error_m_is_two_sided_vertex_to_surface_distance():
    tri = np.array([[0, 0, 0], [1, 0, 0], [0, 0, 1]], dtype=np.float64), np.array([0, 1, 2])
    lifted = tri[0] + [0, 0.25, 0], tri[1]
    assert library.lod_error_m(tri, tri) == 0.0
    assert library.lod_error_m(tri, lifted) == pytest.approx(0.25)
    far = np.array([[3, 0, 0], [4, 0, 0], [3, 0, 1]], dtype=np.float64), tri[1]   # nearest point is a vertex
    assert library.lod_error_m(tri, far) == pytest.approx(3.0)   # (0, 0, 0) to (3, 0, 0), (4, 0, 0) to (1, 0, 0)


def test_error_px_inverts_8_3_with_token_scale():
    lod = {"view_distance_m": 1.5, "ppd": 30.0}
    assert library.error_px(0.0, 5.0, lod, 0.025) == 0.0
    # 5 m entity drawn 25 mm: 0.2 m of error is 1 mm on the table, 1 mm at 1.5 m is 0.0382 deg, 1.146 px at 30 ppd
    assert library.error_px(0.2, 5.0, lod, 0.025) == pytest.approx(1.1459, abs=1e-4)


def test_pixel_error_max_matches_profile_by_ppd():
    profiles, lods = config.load_profiles(ROOT), config.load_entity_lods(ROOT)["lod"]
    assert [library.pixel_error_max(profiles, lod) for lod in lods] == [1.0, 2.0, 2.0]
    assert library.pixel_error_max(profiles, {"ppd": 99.0}) == 1.0   # no match: strictest


# ---------------------------------------------------------------- ENTD-07

def test_rule_ENTD_07_pass(root):
    write_entity(root)
    r = check("ENTD-07", root)
    assert r.status == "PASS" and r.fix_hint == "", r.message


def test_rule_ENTD_07_fail(root):
    write_entity(root, lod2_scale=0.5)   # LOD 2 shrinks by 0.5 m: about 14 px at 1.5 m, 30 ppd
    r = check("ENTD-07", root)
    assert r.status == "FAIL" and "LOD 2" in r.fix_hint, r.message


def test_entd07_skip_and_missing(root):
    c = ctx(root)
    c.options["skip_entities"] = True
    assert RULES["ENTD-07"].check(c, SCOPE).status == "SKIP"
    assert RULES["ENTD-07"].check(ctx(root), SCOPE).status == "FAIL"   # no GLBs


# ---------------------------------------------------------------- library.json and ENTD-08

def _lib_toml(root: Path, version: int) -> None:
    with (root / "entity_lods.toml").open("a", encoding="utf-8") as f:
        f.write(f'\n[library.{ENT}]\nname = "Test box"\nversion = {version}\n')


def test_rule_ENTD_08_pass(root):
    write_entity(root)
    _lib_toml(root, 1)
    path = library.write(root, [ENT], [])
    doc = json.loads(path.read_text(encoding="utf-8"))
    assert config.schema_errors(doc, "library") == []
    e = doc["entities"][0]
    assert (e["id"], e["name"], e["version"], e["thumbnail"]) == (ENT, "Test box", 1, f"{ENT}/{ENT}_thumb.png")
    assert [lod["tris_max"] for lod in e["lods"]] == [7000, 1500, 400]
    assert e["gates"] == {"source": "SKIP", "deliverable": "SKIP"}
    r = check("ENTD-08", root)
    assert r.status == "PASS", r.message


def test_rule_ENTD_08_fail(root):
    d = write_entity(root)
    _lib_toml(root, 1)
    library.write(root, [ENT], [])
    (d / f"{ENT}_thumb.png").write_bytes(b"\x89PNG changed")   # file changed after the manifest was written
    r = check("ENTD-08", root)
    assert r.status == "FAIL" and "thumbnail" in r.fix_hint, r.message


def test_entd08_fails_without_version_or_manifest(root):
    write_entity(root)
    assert check("ENTD-08", root).status == "FAIL"   # no library.json
    library.write(root, [ENT], [])                    # no [library.<id>]: version 0
    r = check("ENTD-08", root)
    assert r.status == "FAIL" and "version 0" in r.fix_hint, r.message


def test_library_gates_come_from_records(root):
    write_entity(root)
    _lib_toml(root, 1)
    recs = [{"scope": SCOPE, "rule": "ENT-04", "status": "FAIL"}, {"scope": SCOPE, "rule": "ENTD-01", "status": "PASS"},
            {"scope": "fixture:x", "rule": "ENT-01", "status": "FAIL"}]
    doc = json.loads(library.write(root, [ENT], recs).read_text(encoding="utf-8"))
    assert doc["entities"][0]["gates"] == {"source": "FAIL", "deliverable": "PASS"}


# ---------------------------------------------------------------- catalog page

def test_catalog_page_is_static_same_origin_and_plain(root):
    write_entity(root)
    _lib_toml(root, 1)
    library.write(root, [ENT], [])
    site = root / "site"
    (site / "data" / "entities").mkdir(parents=True)
    shutil.copy2(root / "dist" / "entities" / "library.json", site / "data" / "entities" / "library.json")
    page = library.write_catalog(site).read_text(encoding="utf-8")
    assert page.count('class="card"') == 1 and "Test box" in page and "version 1" in page
    assert "7,000" in page and f"../data/entities/{ENT}/{ENT}_thumb.png" in page
    urls = re.findall(r'(?:src|href)="([^"]+)"', page)
    assert urls and all(not re.match(r"^[a-z]+:|^//", u) for u in urls if u != "data:,"), urls   # no off-origin request; `data:,` is the empty inline icon (X6), which fetches nothing
    assert chr(0x2014) not in page and not re.search(r"\d{4}-\d\d-\d\dT", page)
    assert library.write_catalog(root / "nowhere") is None


def test_committed_library_entities_are_not_in_the_scene():
    from tilepipe.scene import ENTITIES
    library = config.load_entity_lods(ROOT)["library"]
    library_only = {"ent_canopy_shade_a", "ent_fence_segment_a", "ent_scan_avocado_a"}
    assert set(ENTITIES) <= library.keys()
    assert library_only <= library.keys()
    assert library_only.isdisjoint(ENTITIES)
    assert all(entity["version"] >= 1 for entity in library.values())


def test_initial_catalog_keeps_descriptor_usage_without_revision_enrichment(root):
    directory = write_entity(root)
    descriptor = directory / "entity.json"
    assert library.entry(root, ENT)["usage_domain"] == "scene"
    doc = json.loads(descriptor.read_text(encoding="utf-8"))
    doc["usage_domain"] = "inspection_only"
    descriptor.write_text(json.dumps(doc), encoding="utf-8")
    result = json.loads(library.write(root, [ENT], []).read_text(encoding="utf-8"))
    assert result["entities"][0]["usage_domain"] == "inspection_only"
    doc["usage_domain"] = "unknown"
    descriptor.write_text(json.dumps(doc), encoding="utf-8")
    with pytest.raises(config.UsageError, match="usage_domain"):
        library.write(root, [ENT], [])
