"""Stage layers and rules LAY-01 to LAY-06 (Deviation D-26): one passing and one failing case per rule, plus the
stage's parts. Test names `test_rule_LAY_<nn>_<pass|fail>` are what rule REG-01 looks for."""
import copy
import json
import os
import shutil
import subprocess
from pathlib import Path

import numpy as np
import pytest

from tilepipe import config, geo, layers, offline
from tilepipe.validate import runner
from tilepipe.validate.registry import RULES, Context
from tilepipe.validate.rules_layers import MIN_SAMPLED, lower_rank, registration_offset, sampled, stream_points
from tilepipe.validate.rules_meta import _stage_root, build_into

runner._load_rules()
ROOT = Path(__file__).resolve().parent.parent
AOIS = list(config.load_aois(ROOT))
AOI = config.default_aoi(ROOT)
TILE = "tile"
PROFILES = [f"profile:{n}" for n in config.load_profiles(ROOT)]
EXTENT = float(geo.TILE_M)


@pytest.fixture(scope="module")
def built(tmp_path_factory) -> Path:
    root = tmp_path_factory.mktemp("layers_built")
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


def with_budget(ctx: Context, key: str, value) -> Context:
    ctx.profiles = copy.deepcopy(ctx.profiles)
    for p in ctx.profiles.values():
        p["budget"][key] = value
    return ctx


def rewrite(path: Path, data: bytes) -> None:
    path.unlink()   # never write through a hard link into `built`
    path.write_bytes(data)


def dist(root: Path) -> Path:
    return config.dist_dir(root, AOI)


# ---------------------------------------------------------------- rules

def test_overlay_schema_binds_each_format_to_its_storage(built):
    tile = json.loads((dist(built) / "tile.json").read_text(encoding="utf-8"))
    overlay = tile["layers"]["overlay"]
    assert overlay == {"format": "RG8_UNORM", "width": 1024, "height": 1024, "bytes": 2097152, "tex_samples": 1}
    assert not config.schema_errors(tile, "tile")
    overlay["format"] = "RGBA8_UNORM"
    assert config.schema_errors(tile, "tile")
    overlay["bytes"] = 4194304
    assert not config.schema_errors(tile, "tile")
    overlay["format"] = "RG8_UNORM"
    assert config.schema_errors(tile, "tile")


def test_rule_LAY_01_pass(built):
    r = run_rule("LAY-01", ctx_of(built), TILE, "PASS")
    assert r.measured <= 20.0


def test_rule_LAY_01_fail(clone):
    """Streams moved 100 m east: the registration search finds the move and the rule fails."""
    f = dist(clone) / layers.STREAMS_FILE
    lines = layers.decode_streams(f.read_bytes(), EXTENT)
    moved = [np.clip(p + [100.0, 0.0], 0, EXTENT) for p in lines]
    rewrite(f, layers.encode_streams(moved, EXTENT))
    r = run_rule("LAY-01", ctx_of(clone), TILE, "FAIL")
    assert 80.0 <= r.measured <= 120.0, r.message


def test_rule_LAY_01_pass_reports_sampled_count(built):
    r = run_rule("LAY-01", ctx_of(built), TILE, "PASS")
    n = len(sampled(stream_points(ctx_of(built))))
    assert n >= MIN_SAMPLED and f"{n} stream vertices sampled" in r.message


def test_rule_LAY_01_no_sampled_vertex_is_not_a_zero_metre_pass(clone):
    """Every stream vertex lies within 100 m of the tile edge, so none is sampled. The old code searched an empty
    sample, found offset 0 m and passed. Now the rule reports SKIP with the count and the minimum."""
    f = dist(clone) / layers.STREAMS_FILE
    lines = layers.decode_streams(f.read_bytes(), EXTENT)
    rewrite(f, layers.encode_streams([np.clip(p, 0, 100.0) for p in lines], EXTENT))
    ctx = ctx_of(clone)
    assert len(sampled(stream_points(ctx))) == 0
    r = RULES["LAY-01"].check(ctx, TILE)
    assert r.status == "SKIP" and r.status != "PASS"
    assert r.message.startswith("LAY-01 SKIP tile: 0 stream vertices sampled") and f"minimum {MIN_SAMPLED}" in r.message


def test_rule_LAY_01_few_sampled_vertices_are_below_the_minimum(clone):
    f = dist(clone) / layers.STREAMS_FILE
    one = [np.array([[1000.0, 1000.0], [1010.0, 1000.0]])]
    rewrite(f, layers.encode_streams(one, EXTENT))
    r = RULES["LAY-01"].check(ctx_of(clone), TILE)
    assert r.status == "SKIP" and "2 stream vertices sampled" in r.message


def test_rule_LAY_02_pass(built):
    run_rule("LAY-02", ctx_of(built), TILE, "PASS")


@pytest.mark.parametrize("breakage", ["time", "outside", "schema"])
def test_rule_LAY_02_fail(clone, breakage):
    f = config.build_dir(clone, AOI) / "track_wgs84.json"
    doc = json.loads(f.read_text(encoding="utf-8"))
    if breakage == "time":
        doc["points"][5]["t_s"] = doc["points"][4]["t_s"]
    elif breakage == "outside":
        doc["points"][7]["lon"] += 1.0
    else:
        doc["synthetic"] = False
    rewrite(f, config.dumps_json(doc).encode("utf-8"))
    run_rule("LAY-02", ctx_of(clone), TILE, "FAIL")


def test_rule_LAY_03_pass(built):
    run_rule("LAY-03", ctx_of(built), TILE, "PASS")


def test_rule_LAY_03_fail(clone):
    f = dist(clone) / layers.TRACK_FILE
    data = bytearray(f.read_bytes())
    data[0] ^= 1
    rewrite(f, bytes(data))
    run_rule("LAY-03", ctx_of(clone), TILE, "FAIL")


@pytest.mark.parametrize("scope", PROFILES)
def test_rule_LAY_04_pass(built, scope):
    run_rule("LAY-04", ctx_of(built), scope, "PASS")


def test_rule_LAY_04_fail(built):
    """With the draw budget at the static and scatter draws, the marker's one draw does not fit."""
    ctx = ctx_of(built)
    tile = json.loads((dist(built) / "tile.json").read_text(encoding="utf-8"))
    p = tile["profiles"]["mobile_ar"]
    used = p["terrain_draws"] + len(tile["entities"]) + 1 + p.get("scatter", {}).get("draws", 0)
    run_rule("LAY-04", with_budget(ctx, "draw_calls_max", used), "profile:mobile_ar", "FAIL")


@pytest.mark.parametrize("scope", PROFILES)
def test_rule_LAY_05_pass(built, scope):
    run_rule("LAY-05", ctx_of(built), scope, "PASS")


@pytest.mark.parametrize("budget", [("terrain_tex_samples_max", 2), ("texture_bytes_max", 8_000_000)])
def test_rule_LAY_05_fail(built, budget):
    run_rule("LAY-05", with_budget(ctx_of(built), *budget), PROFILES[0], "FAIL")


def test_rule_LAY_05_fail_comment(clone):
    f = clone / "viewer" / "src" / "shaders" / "layers_overlay.glsl"
    rewrite(f, f.read_bytes().replace(b"// TEXTURE_SAMPLES: 2", b"// TEXTURE_SAMPLES: 3"))
    run_rule("LAY-05", ctx_of(clone), PROFILES[0], "FAIL")


@pytest.mark.parametrize("scope", PROFILES)
def test_rule_LAY_06_pass(built, scope):
    run_rule("LAY-06", ctx_of(built), scope, "PASS")


def test_rule_LAY_06_fail(built):
    run_rule("LAY-06", with_budget(ctx_of(built), "web_payload_bytes_max", 1_000_000), PROFILES[0], "FAIL")


# ---------------------------------------------------------------- stage parts

def test_manifest_block_and_files(built):
    tile = json.loads((dist(built) / "tile.json").read_text(encoding="utf-8"))
    L = tile["layers"]
    config.check_schema(tile, "tile", "tile.json")
    for k in ("streams", "track"):
        data = (dist(built) / L[k]["file"]).read_bytes()
        assert len(data) == L[k]["bytes"]
    assert L["track"]["synthetic"] is True and L["track"]["label"].startswith("Synthetic track")
    assert L["streams"]["credit"].endswith("Public domain.")
    sums = (dist(built) / "outputs.sha256").read_text(encoding="utf-8")
    assert layers.STREAMS_FILE in sums and layers.TRACK_FILE in sums


def test_generate_is_deterministic(built):
    a, b = layers.generate(built, AOI), layers.generate(built, AOI)
    assert a[0] == b[0] and config.dumps_json(a[1]) == config.dumps_json(b[1])


@pytest.mark.parametrize("aoi", AOIS)
def test_every_aoi_generates_a_valid_registered_layer(tmp_path, aoi):
    """No AOI-specific constant: both AOIs, in two UTM zones, project and register through the same code."""
    _stage_root(ROOT, tmp_path)
    build_into(tmp_path, aoi)
    files, block, doc = layers.generate(tmp_path, aoi)
    g = json.loads((config.build_dir(tmp_path, aoi) / "geo.json").read_text(encoding="utf-8"))
    assert layers.track_problems(doc, EXTENT, g) == []
    pts = np.vstack(layers.decode_streams(files[layers.STREAMS_FILE], EXTENT))
    assert pts.min() >= 0 and pts.max() <= EXTENT
    h = np.load(config.build_dir(tmp_path, aoi) / "h_full.npy")
    dx, dz, _ = registration_offset(h, pts)
    assert np.hypot(dx, dz) <= 20.0
    assert block["track"]["start"]["mgrs"][:2] == str(g["zone"])


def test_track_round_trips_through_wgs84(built):
    """The track is written in WGS84 and projected back: UTM matches the generated path to well under a centimeter."""
    g = json.loads((config.build_dir(built, AOI) / "geo.json").read_text(encoding="utf-8"))
    doc = layers.make_track(g, EXTENT, np.random.default_rng(layers.SEED))
    rows = layers.project_track(doc, g)
    step = np.hypot(*np.diff(rows[:, 1:], axis=0).T)
    assert np.allclose(step, layers.TRACK_SPEED_M_S * layers.TRACK_STEP_S, atol=0.5)
    assert (np.diff(rows[:, 0]) == layers.TRACK_STEP_S).all()


def test_clip_polyline_cases():
    sq = (0.0, 10.0)
    inside = np.array([[1.0, 1.0], [5.0, 5.0], [9.0, 2.0]])
    assert len(layers.clip_polyline(inside, *sq)) == 1 and np.allclose(layers.clip_polyline(inside, *sq)[0], inside)
    across = np.array([[-5.0, 5.0], [15.0, 5.0]])
    (piece,) = layers.clip_polyline(across, *sq)
    assert np.allclose(piece, [[0.0, 5.0], [10.0, 5.0]])
    out_and_back = np.array([[5.0, 5.0], [5.0, 20.0], [6.0, 20.0], [6.0, 5.0]])
    pieces = layers.clip_polyline(out_and_back, *sq)
    assert len(pieces) == 2 and np.allclose(pieces[0], [[5, 5], [5, 10]]) and np.allclose(pieces[1], [[6, 10], [6, 5]])
    assert layers.clip_polyline(np.array([[20.0, 20.0], [30.0, 30.0]]), *sq) == []


def test_thin_and_quantize_round_trip():
    p = np.array([[0.0, 0.0], [1.0, 0.0], [12.0, 0.0], [13.0, 0.0], [30.0, 0.5]])
    t = layers.thin(p, 10.0)
    assert np.allclose(t, [[0, 0], [12, 0], [30, 0.5]])
    back = layers.decode_streams(layers.encode_streams([t, p], EXTENT), EXTENT)
    assert len(back) == 2 and np.abs(back[1] - p).max() <= EXTENT / layers.Q_MAX


def test_lower_rank_finds_the_valley():
    x = np.abs(np.arange(-20, 21, dtype=np.float64))
    h = np.tile(x, (41, 1))   # a V valley along the middle column
    r = lower_rank(h, 3)
    assert r[20, 20] == 0.0 and r[20, 5] > 0.3


def test_fetch_streams_is_a_no_op_when_committed(tmp_path, capsys):
    _stage_root(ROOT, tmp_path, ("aois.toml", "data/source"))
    with offline.offline():
        layers.fetch_streams(tmp_path, AOI)
    assert "nothing to do" in capsys.readouterr().out


def test_fetch_streams_needs_the_network(tmp_path):
    _stage_root(ROOT, tmp_path, ("aois.toml",))
    with offline.offline(), pytest.raises(offline.OfflineError):
        layers.fetch_streams(tmp_path, AOI)


def test_committed_streams_match_their_provenance():
    for aoi in AOIS:
        gj, meta = layers.streams_paths(ROOT, aoi)
        m = json.loads(meta.read_text(encoding="utf-8"))
        assert m["sha256"] == layers._sha(gj.read_bytes())
        assert m["query"].startswith(layers.NHD_SERVICE) and m["credit"] == layers.NHD_CREDIT
        assert m["responses"] and all(len(r["sha256"]) == 64 and r["bytes"] > 0 for r in m["responses"])
        # the committed crop is the deterministic writer's output and is already a tile crop
        feats = json.loads(gj.read_text(encoding="utf-8"))["features"]
        assert layers.dumps_features(feats) == gj.read_bytes() and len(feats) == m["features"] <= m["features_served"]
        g = geo.tile_geometry(config.load_aoi(ROOT, aoi))
        assert layers.crop_to_tile(feats, g, EXTENT) == feats
        assert all(f["properties"] == {} for f in feats)


def test_crop_to_tile_keeps_vertices_and_the_clipped_lines():
    """The crop drops only segments outside the tile and keeps every other vertex bit for bit, so stage layers
    encodes the same streams from the crop as from the whole served lines."""
    g = geo.tile_geometry(config.load_aoi(ROOT, AOI))
    corner = geo.to_lonlat(g["epsg"], [(g["E0"], g["N_top"])])[0]
    deg = 0.2   # about 20 km, twice the tile
    line = [[corner[0] + deg * t, corner[1] - deg * (0.5 - abs(t - 0.5))] for t in np.linspace(-0.3, 1.3, 400)]
    outside = [[corner[0] - deg, corner[1] + deg], [corner[0] - deg, corner[1] + 1.1 * deg]]
    feats = [{"type": "Feature", "id": 1, "geometry": {"type": "LineString", "coordinates": line}},
             {"type": "Feature", "id": 2, "geometry": {"type": "LineString", "coordinates": outside}}]
    crop = layers.crop_to_tile(feats, g, EXTENT)
    assert [f["id"] for f in crop] == [1]
    kept = [pt for run in crop[0]["geometry"]["coordinates"] for pt in run]
    assert 2 < len(kept) < len(line) and all(pt in line for pt in kept)

    def lines(fs):
        parts = [c for f in fs for c in layers._parts(f["geometry"])]
        out = []
        for c in parts:
            a = np.array(c)
            out += layers.clip_polyline(layers._to_tl(g, *layers._project("EPSG:4269", g["epsg"], a[:, 0], a[:, 1])),
                                        0.0, EXTENT)
        return layers.encode_streams([layers.thin(p) for p in out], EXTENT)
    assert lines(crop) == lines(feats)
    assert json.loads(layers.dumps_features(crop)) == {"features": crop, "type": "FeatureCollection"}


def test_viewer_layers_wiring():
    js = (ROOT / "viewer" / "src" / "layers.js").read_text(encoding="utf-8")
    assert "fetch(url, {signal})" in js and "http" not in js.replace("HTTP ${", "")
    assert "getBuffer(base + L.streams.file,signal)" in js and "getBuffer(base + L.track.file,signal)" in js
    hud = (ROOT / "viewer" / "src" / "hud.js").read_text(encoding="utf-8")
    assert "check('layers'" in hud and "btn-track" in hud and "Track, synthetic" in hud


def test_layer_shader_splice_compiles():
    r = subprocess.run(["node", str(ROOT / "tests" / "glsl_compile.mjs")], capture_output=True, text=True, cwd=ROOT)
    if r.returncode == 77:
        pytest.skip(r.stdout.strip())
    assert r.returncode == 0, r.stdout + r.stderr
    assert "PASS terrain.vert.glsl + terrain+layers_overlay" in r.stdout


# ---------------------------------------------------------------- viewer (tests/layers_check.mjs)

@pytest.mark.skipif(not shutil.which("node"), reason="node not found")
def test_viewer_layers_toggle_and_counts():
    """Runs tests/layers_check.mjs the way test_viewer_scatter_toggle_and_counts runs scatter_check.mjs. The script
    opens every AOI of aois.toml, so the test skips unless each one has a built tile."""
    import threading

    from tilepipe import site
    if not all((config.dist_dir(ROOT, a) / "tile.json").exists() for a in AOIS):
        pytest.skip("dist/ is not built for every AOI")
    site.build(ROOT, AOI)
    server = site.make_server(ROOT, 0)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        r = subprocess.run(["node", str(ROOT / "tests" / "layers_check.mjs"), f"http://127.0.0.1:{server.server_address[1]}"],
                           cwd=ROOT, capture_output=True, text=True, timeout=900)
    finally:
        server.shutdown()
        server.server_close()
    if r.returncode == 77:
        pytest.skip(r.stdout.strip())
    assert r.returncode == 0 and "FAIL" not in r.stdout, r.stdout + r.stderr
