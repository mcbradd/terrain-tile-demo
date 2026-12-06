"""Stage scatter and rules SCT-01 to SCT-05 (Deviation D-23): one passing and one failing case per rule, plus the
generator's parts. Test names `test_rule_SCT_<nn>_<pass|fail>` are what rule REG-01 looks for."""
import copy
import json
import os
import shutil
from pathlib import Path

import numpy as np
import pytest

from tilepipe import config, scatter
from tilepipe.config import UsageError
from tilepipe.validate import runner
from tilepipe.validate.registry import RULES, Context
from tilepipe.validate.rules_meta import _stage_root, build_into

runner._load_rules()
ROOT = Path(__file__).resolve().parent.parent
AOI = config.default_aoi(ROOT)
TILE = "tile"
PROFILES = [f"profile:{n}" for n in config.load_profiles(ROOT)]


@pytest.fixture(scope="module")
def built(tmp_path_factory) -> Path:
    root = tmp_path_factory.mktemp("scatter_built")
    _stage_root(ROOT, root)
    build_into(root, AOI)
    return root


def _link(src, dst):
    try:
        os.link(src, dst)
    except OSError:
        shutil.copy2(src, dst)


@pytest.fixture
def clone(built, tmp_path) -> Path:
    dst = tmp_path / "clone"
    shutil.copytree(built, dst, copy_function=_link)
    return dst


def ctx_of(root: Path) -> Context:
    return Context(root=root, aoi=AOI, profiles=config.load_profiles(root), looks=config.load_looks(root),
                   entity_lods=config.load_entity_lods(root), options={})


def run_rule(rid: str, ctx: Context, scope: str, want: str):
    r = RULES[rid].check(ctx, scope)
    assert r.rule == rid and r.scope == scope and r.status == want, r.message
    assert r.message.startswith(f"{rid} {want} {scope}: measured ")
    assert bool(r.fix_hint) == (want != "PASS")
    return r


def test_rock_footprints_clear_stream_segments():
    lines = [np.array([[100.0, 100.0], [200.0, 100.0]])]
    points = np.array([[150.0, 125.0], [150.0, 125.0], [220.0, 100.0], [250.0, 100.0]])
    radii = np.array([6.0, 4.0, 4.0, 4.0])
    assert scatter.clears_streams(points, radii, lines).tolist() == [False, True, False, True]
    assert scatter.clears_streams(points, radii, []).all()


def with_budget(ctx: Context, key: str, value) -> Context:
    ctx.profiles = copy.deepcopy(ctx.profiles)
    for p in ctx.profiles.values():
        p["budget"][key] = value
    return ctx


def rewrite(path: Path, data: bytes) -> None:
    path.unlink()   # never write through a hard link into `built`
    path.write_bytes(data)


# ---------------------------------------------------------------- rules

@pytest.mark.parametrize("scope", PROFILES)
def test_rule_SCT_01_pass(built, scope):
    run_rule("SCT-01", ctx_of(built), scope, "PASS")


def test_rule_SCT_01_fail(built):
    run_rule("SCT-01", with_budget(ctx_of(built), "frame_tris_max", 100_000), PROFILES[0], "FAIL")


@pytest.mark.parametrize("scope", PROFILES)
def test_rule_SCT_02_pass(built, scope):
    run_rule("SCT-02", ctx_of(built), scope, "PASS")


def test_rule_SCT_02_fail(built):
    run_rule("SCT-02", with_budget(ctx_of(built), "draw_calls_max", 5), PROFILES[0], "FAIL")


@pytest.mark.parametrize("scope", PROFILES)
def test_rule_SCT_03_pass(built, scope):
    run_rule("SCT-03", ctx_of(built), scope, "PASS")


def test_rule_SCT_03_fail(built):
    run_rule("SCT-03", with_budget(ctx_of(built), "web_payload_bytes_max", 1_000_000), PROFILES[0], "FAIL")


def test_rule_SCT_04_pass(built):
    run_rule("SCT-04", ctx_of(built), TILE, "PASS")


def test_rule_SCT_04_fail(clone):
    f = config.dist_dir(clone, AOI) / "scatter_rock.f32.bin"
    data = bytearray(f.read_bytes())
    data[0] ^= 1
    rewrite(f, bytes(data))
    r = run_rule("SCT-04", ctx_of(clone), TILE, "FAIL")
    assert "scatter_rock.f32.bin" in r.fix_hint


def test_rule_SCT_05_pass(built):
    run_rule("SCT-05", ctx_of(built), TILE, "PASS")


def test_rule_SCT_05_fail(clone):
    # tighten the rock class after the build: instances placed under the old limit now stand too steep
    f = clone / "biomes.toml"
    text = f.read_text(encoding="utf-8")
    assert "scatter_slope_max_deg = 50.0" in text
    rewrite(f, text.replace("scatter_slope_max_deg = 50.0", "scatter_slope_max_deg = 33.0").encode("utf-8"))
    r = run_rule("SCT-05", ctx_of(clone), TILE, "FAIL")
    assert "class rock allows 33" in r.fix_hint


# ---------------------------------------------------------------- stage and manifest

def test_generate_is_deterministic(built):
    a, b = scatter.generate(built, AOI), scatter.generate(built, AOI)
    assert a == b


def test_manifest_block_and_budget(built):
    tile = json.loads((config.dist_dir(built, AOI) / "tile.json").read_text(encoding="utf-8"))
    assert config.schema_errors(tile, "tile") == []
    s = tile["scatter"]
    assert [c["name"] for c in s["classes"]] == [c["name"] for c in scatter.load_rules(ROOT)["class"]]
    assert sum(c["cells"] for c in s["classes"]) == scatter.CELLS ** 2
    for name, p in tile["profiles"].items():
        sc = p["scatter"]
        assert 0 < sc["tris"] <= sc["tris_max"], name
        assert sc["draws"] == len(s["meshes"])
        for m in s["meshes"]:
            assert sc["instances"][m["id"]] <= m["instances"]
    # the stored list is as long as the largest profile prefix
    for m in s["meshes"]:
        assert m["instances"] == max(p["scatter"]["instances"][m["id"]] for p in tile["profiles"].values())
        data = (config.dist_dir(built, AOI) / m["instances_file"]).read_bytes()
        assert len(data) == m["instances_bytes"] == 20 * m["instances"]


def test_tris_budget_arithmetic():
    prof = config.load_profiles(ROOT)["mobile_ar"]
    frame = prof["budget"]["frame_tris_max"]
    assert scatter.tris_budget(prof, 100_000, 30_000) == frame - frame // 10 - 100_000 - 30_000 - 16


def test_instance_heights_follow_the_mesh_surface(built):
    from tilepipe import lod
    hn = lod.h_node(np.load(config.build_dir(built, AOI) / "h_full.npy"))
    inst = scatter.read_instances((config.dist_dir(built, AOI) / "scatter_rock.f32.bin").read_bytes())
    i, j = np.rint(inst[:, 0] / 10).astype(int), np.rint(inst[:, 2] / 10).astype(int)
    # within the relief of one 10 m cell of the node grid
    assert np.all(np.abs(inst[:, 1] - hn[j, i]) < 40.0)


# ---------------------------------------------------------------- parts

def test_flow_cells_on_a_plane_and_a_valley():
    x = np.arange(16, dtype=np.float64)
    plane = np.tile(-x, (8, 1))                       # falls to the east: every row drains along itself
    acc = scatter.flow_cells(plane)
    assert (acc[:, -1] == 16).all() and (acc[:, 0] == 1).all()
    valley = np.abs(np.arange(9, dtype=np.float64) - 4)[:, None] * 10 - x[None, :] * 0.01
    acc = scatter.flow_cells(valley)
    assert acc[4, -1] == valley.size                   # the whole grid drains to the valley outlet


def test_classify_first_match_and_aspect_wrap():
    f = {"slope_deg": np.array([[40.0, 20.0, 10.0, 10.0]]), "aspect_deg": np.array([[0.0, 0.0, 350.0, 180.0]]),
         "t": np.zeros((1, 4)), "flow_cells": np.ones((1, 4), dtype=np.int64)}
    classes = [{"name": "steep", "slope_deg_min": 30.0}, {"name": "north", "aspect_deg": [315.0, 45.0]},
               {"name": "rest"}]
    assert scatter.classify(f, classes).tolist() == [[0, 1, 1, 2]]


@pytest.mark.parametrize("shape", sorted(scatter.SHAPES))
def test_meshes_are_closed_outward_and_unit_size(shape):
    pos, idx = scatter.SHAPES[shape](np.random.default_rng(scatter.SEED))
    tri = pos[idx.reshape(-1, 3)].astype(np.float64)
    vol = np.einsum("ij,ij->i", tri[:, 0], np.cross(tri[:, 1], tri[:, 2])).sum() / 6
    assert vol > 0                                     # outward winding: positive signed volume
    edges = np.sort(np.concatenate([idx.reshape(-1, 3)[:, [a, b]] for a, b in ((0, 1), (1, 2), (2, 0))]), axis=1)
    _, n = np.unique(edges, axis=0, return_counts=True)
    assert (n == 2).all()                              # closed: every edge has two faces
    assert abs(pos[:, 1].min()) < 1e-6 and abs(np.ptp(pos, axis=0).max() - 1) < 1e-6


def test_load_rules_rejects_bad_files(tmp_path):
    good = (ROOT / "biomes.toml").read_text(encoding="utf-8")
    for bad in (good.replace('name = "sand"', 'name = "sand"\nt_min = 0.1'),     # last class has a condition
                good.replace('shape = "rock"', 'shape = "cube"'),
                good.replace('density_per_km2 = { shade', 'density_per_km2 = { lava = 1.0, shade'),
                good.replace('color_srgb = "#B8A882"', 'color_srgb = "#b8a882"')):
        assert bad != good
        (tmp_path / "biomes.toml").write_text(bad, encoding="utf-8")
        with pytest.raises(UsageError):
            scatter.load_rules(tmp_path)
    (tmp_path / "biomes.toml").unlink()
    with pytest.raises(UsageError):
        scatter.load_rules(tmp_path)


# ---------------------------------------------------------------- viewer (tests/scatter_check.mjs)

@pytest.mark.skipif(not shutil.which("node"), reason="node not found")
def test_viewer_scatter_toggle_and_counts():
    import subprocess
    import threading
    from tilepipe import site
    if not (config.dist_dir(ROOT, AOI) / "tile.json").exists():
        pytest.skip("dist/ is not built")
    site.build(ROOT, AOI)
    server = site.make_server(ROOT, 0)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        r = subprocess.run(["node", str(ROOT / "tests" / "scatter_check.mjs"), f"http://127.0.0.1:{server.server_address[1]}"],
                           cwd=ROOT, capture_output=True, text=True, timeout=600)
    finally:
        server.shutdown()
        server.server_close()
    if r.returncode == 77:
        pytest.skip(r.stdout.strip())
    assert r.returncode == 0 and "FAIL" not in r.stdout, r.stdout + r.stderr


# ---------------------------------------------------------------- Blender Import Scatter

def test_blender_import_scatter_operator():
    """Runs blender/scripts/test_scatter_import.py headless. Skips without Blender 5.2 or a built tile."""
    import subprocess
    from tilepipe.cli import blender_exe
    exe = Path(blender_exe())
    dist_root = Path(os.environ.get("TILEPIPE_DIST_ROOT", ROOT))
    if not exe.exists():
        pytest.skip("Blender 5.2 not installed")
    if not list(dist_root.glob("dist/*/tile.json")):
        pytest.skip("no built tile under dist/")
    cmd = [str(exe), "--background", "--factory-startup", "--offline-mode", "--python-exit-code", "1", "--python",
           str(ROOT / "blender" / "scripts" / "test_scatter_import.py"), "--", "--repo-root", str(dist_root)]
    r = subprocess.run(cmd, cwd=ROOT, capture_output=True, text=True, encoding="utf-8", errors="replace")
    assert r.returncode == 0 and "\nOK " in r.stdout, r.stdout[-2000:] + r.stderr[-2000:]
