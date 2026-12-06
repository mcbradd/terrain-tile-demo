"""Site assembly, bounded functional browser cases, and opt-in measurement."""
import os
import json
import subprocess
import threading
import urllib.request
from pathlib import Path

import pytest

from tilepipe import config, site

ROOT = Path(__file__).resolve().parents[1]
AOI = config.default_aoi(ROOT)
NEEDS_DIST = pytest.mark.skipif(not (ROOT / "dist" / AOI / "tile.json").exists(), reason="run `tilepipe build` first")
AOIS = tuple(config.load_aois(ROOT))
PROFILES = tuple(sorted(path.stem for path in (ROOT / "profiles").glob("*.toml")))
ROOM = (ROOT / "assets" / "room.jpg").exists()


@pytest.fixture(scope="module")
def served():
    missing = [aoi for aoi in AOIS if not (ROOT / "dist" / aoi / "tile.json").is_file()]
    if missing and os.environ.get("GITHUB_ACTIONS"):
        pytest.fail("Required AOI builds are missing: " + ", ".join(missing))
    if missing:
        pytest.skip("Build both configured AOIs before site/browser verification: " + ", ".join(missing))
    site.build(ROOT, AOI)
    server = site.make_server(ROOT, 0)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    yield f"http://127.0.0.1:{server.server_address[1]}"
    server.shutdown()
    server.server_close()


@NEEDS_DIST
def test_site_tree_matches_13_9(served):
    out = ROOT / "site"
    for f in ("index.html", "app.js", "app.js.map", "styles.css", "workbench.css", "config.json", ".nojekyll",
              "look/opaque.json", "look/additive.json"):
        assert (out / f).is_file(), f
    tile = json.loads((out / "data" / AOI / "tile.json").read_text(encoding="utf-8"))
    names = {p.name for p in (out / "data" / AOI).iterdir()}
    assert {"tile.json", "scene.json", "terrain_height.rg8.bin", "terrain_nao.rgba8.bin"} <= names
    for prof in tile["profiles"].values():
        assert {b["file"] for b in prof["batches"]} <= names
    if tile.get("terrain_geometry"):
        assert {lod["file"] for chunk in tile["chunks"] for lod in chunk["lods"]} <= names
        startup = json.loads((out / "data" / AOI / "startup.json").read_text())
        assert {item["file"] for item in [*startup["batches"], *startup["textures"]]} <= names
    else:
        assert not any("_lod" in n for n in names), "legacy batch-only publication"
    cfg = json.loads((out / "config.json").read_text(encoding="utf-8"))
    assert {"aoi", "aois", "video_url", "repo_url", "room", "contexts", "reports"} <= cfg.keys()
    assert cfg["contexts"][AOI] == sorted(tile["profiles"])
    assert (out / cfg["reports"][AOI]).is_file()
    assert (out / "library" / "catalog.html").is_file()
    for route in ("library", "report"):
        assert '<base href="../">' in (out / route / "index.html").read_text(encoding="utf-8")
    for aoi in cfg["aois"]:
        assert '<base href="../../">' in (out / "report" / aoi / "index.html").read_text(encoding="utf-8")
    assert not {"sourceCommit", "unity_path", "evidence"} & cfg.keys()
    assert cfg["aois"][AOI] == tile["name"]
    hosted = sorted(d.name for d in (out / "data").iterdir() if (d / "tile.json").is_file())
    assert sorted(cfg["aois"]) == hosted, "every hosted AOI is offered in the HUD switch (D-22)"
    html = (out / "index.html").read_text(encoding="utf-8")
    assert html.count("<base href=") == 1 and '<base href="./">' in html
    assert "default-src 'self'; img-src 'self' data: blob:; connect-src 'self' blob:; style-src 'self' 'unsafe-inline'" in html
    assert "__TILEPIPE_PROFILES__" not in (out / "app.js").read_text(encoding="utf-8")


@NEEDS_DIST
def test_every_shipped_page_has_an_inline_empty_icon(served):
    """X6: browsers ask for /favicon.ico when a page names no icon, and the site answered 404. An inline empty icon
    stops the request and fetches no file."""
    icon = '<link rel="icon" href="data:,">'
    pages = [ROOT / "site" / "index.html", *sorted((ROOT / "site").glob("*/*.html"))]
    assert {p.parent.name for p in pages[1:]} >= {"report", "library"}, pages
    for p in pages:
        assert icon in p.read_text(encoding="utf-8"), p
    assert not (ROOT / "site" / "favicon.ico").exists()


@NEEDS_DIST
def test_esbuild_output_is_logged(served):
    log = ROOT / "build" / "logs" / "esbuild.log"   # 3.3 rule 7
    assert log.read_text(encoding="utf-8").startswith("exit 0" + chr(10))
    assert not list((ROOT / "site").rglob("esbuild.log")) and not list((ROOT / "dist").rglob("esbuild.log"))


@NEEDS_DIST
def test_serve_mime_types(served):
    for path, mime in ((f"data/{AOI}/terrain_workstation_b00.glb", "model/gltf-binary"),
                       (f"data/{AOI}/terrain_height.rg8.bin", "application/octet-stream"),
                       ("app.js", "text/javascript"), ("", "text/html")):
        with urllib.request.urlopen(f"{served}/{path}") as r:
            assert r.headers.get_content_type() == mime, path


@pytest.mark.functional
def test_published_component_gallery(served):
    result = browser_check("tests/gallery_published_check.mjs", served + "/")
    assert result.returncode == 0, result.stdout + result.stderr


@pytest.mark.functional
def test_integrated_pbr_scene_and_target_lifetime(served):
    result = browser_check("tests/scene_material_check.mjs", served + "/")
    assert result.returncode == 0, result.stdout + result.stderr


@pytest.mark.functional
def test_production_workbench_routes(served):
    result = browser_check("tests/production_workbench_check.mjs", served + "/")
    assert result.returncode == 0, result.stdout + result.stderr


@pytest.mark.functional
def test_production_release_status_with_simulated_endpoints(served):
    result = browser_check("tests/production_release_status_check.mjs", served + "/")
    assert result.returncode == 0, result.stdout + result.stderr


@pytest.mark.functional
def test_production_coarse_frame_and_stream_recovery(served):
    result = browser_check("tests/production_streaming_check.mjs", served + "/")
    assert result.returncode == 0, result.stdout + result.stderr


@pytest.mark.functional
def test_production_immersive_renderer_simulation(served):
    result = browser_check("tests/production_xr_check.mjs", served + "/")
    assert result.returncode == 0, result.stdout + result.stderr


@pytest.mark.functional
def test_production_canonical_cross_sections(served):
    result = browser_check("tests/production_analysis_check.mjs", served + "/")
    assert result.returncode == 0, result.stdout + result.stderr


@pytest.mark.functional
@pytest.mark.parametrize("scenario", ("guide", "recovery", "targets"))
def test_remaining_workbench_entries(served, scenario):
    # Recovery exercises ten real context retries and ten navigation cancellations.
    budget = 240 if scenario == "recovery" else 120
    result = browser_check(f"tests/production_{scenario}_check.mjs", served + "/", timeout=budget)
    assert result.returncode == 0, result.stdout + result.stderr


@pytest.mark.functional
def test_local_capture_exports_only_after_user_action(served):
    result = browser_check("tests/production_benchmark_check.mjs", served + "/")
    assert result.returncode == 0, result.stdout + result.stderr


@pytest.mark.functional
def test_public_source_and_workflow_evidence(served):
    result = browser_check("tests/production_asset_evidence_check.mjs", served + "/")
    assert result.returncode == 0, result.stdout + result.stderr


def browser_check(*args, timeout=120):
    # Leave the child watchdog time to clean up the browser process tree.
    return subprocess.run(["node", "tools/release/browser_watchdog.mjs", str(timeout * 1000), *args],
                          cwd=ROOT, capture_output=True, encoding="utf-8", errors="replace", timeout=timeout + 10)


def node_check(*args, timeout=130):
    return subprocess.run(["node", *args], cwd=ROOT, capture_output=True, encoding="utf-8",
                          errors="replace", timeout=timeout)


@pytest.fixture(scope="module")
def functional_cases(served, tmp_path_factory, request):
    directory = Path(os.environ["TILEPIPE_VERIFICATION_DIR"]) if "TILEPIPE_VERIFICATION_DIR" in os.environ else (
        tmp_path_factory.mktemp("wp10-functional")
    )
    matrix = directory / "expected.json"
    listed = node_check("tests/functional_matrix.mjs", "--phase", "candidate", "--list", "--out", str(matrix), timeout=10)
    assert listed.returncode == 0, listed.stderr
    cases = json.loads(matrix.read_text(encoding="utf-8"))["cases"]
    required = {(aoi, profile, "probe") for aoi in AOIS for profile in PROFILES}
    required.update((aoi, "workstation", case) for aoi in AOIS for case in ("controls", "tour"))
    assert {(item["aoi"], item["profile"], item["scenario"]) for item in cases} == required
    yield served, matrix, directory

    # Partial pytest invocations are useful while debugging; only a full selected matrix can pass aggregation.
    selected = {(item.callspec.params["aoi"], item.callspec.params["profile"], item.callspec.params["scenario"])
                for item in request.session.items if item.name.startswith("test_wp10_functional_case[")}
    if selected == required:
        result = node_check("tests/functional_matrix.mjs", "--expected", str(matrix), "--aggregate", str(directory), timeout=10)
        assert result.returncode == 0, result.stdout + result.stderr


FUNCTIONAL_CASES = [
    pytest.param(aoi, profile, "probe", marks=pytest.mark.correctness)
    for aoi in AOIS for profile in PROFILES
] + [
    pytest.param(aoi, "workstation", case, marks=pytest.mark.functional)
    for aoi in AOIS for case in ("controls", "tour")
]


@pytest.mark.parametrize("aoi,profile,scenario", FUNCTIONAL_CASES)
def test_wp10_functional_case(functional_cases, aoi, profile, scenario):
    served, matrix, directory = functional_cases
    identity = "__".join(("chromium", scenario, "desktop", "fine", aoi, profile))
    result = node_check("tests/functional_matrix.mjs", "--expected", str(matrix), "--base-url", served,
                        "--case-shard", identity, "--out", str(directory))
    assert result.returncode == 0, result.stdout + result.stderr


@pytest.mark.functional
def test_broken_control_fails_with_software_rendering(served, tmp_path):
    result = node_check("tests/wp10_check.mjs", served, "--case", "controls", "--skip-bench", "--software",
                        "--break-control", "--diagnostics", str(tmp_path / "broken-control"))
    assert result.returncode == 1, result.stdout + result.stderr
    assert "PASS software WebGL renderer" in result.stdout, result.stdout
    assert "FAIL key W toggles wireframe" in result.stdout, result.stdout
    assert "PASS functional checks never enter bench mode" in result.stdout, result.stdout


@pytest.mark.measurement
@pytest.mark.skipif(os.environ.get("TILEPIPE_RUN_MEASUREMENTS") != "1",
                    reason="set TILEPIPE_RUN_MEASUREMENTS=1 to opt into desktop GPU timing")
@pytest.mark.parametrize("aoi", AOIS)
def test_bench_writes_valid_bench_json(served, tmp_path, aoi):
    result = node_check("tests/measurement_check.mjs", served, "--aoi", aoi, "--out", str(tmp_path))
    receipt = json.loads((tmp_path / "measurement.json").read_text(encoding="utf-8"))
    if result.returncode == 77:
        assert receipt["status"] == "unavailable" and receipt["reason"]
        pytest.skip(receipt["reason"])
    assert result.returncode == 0 and receipt["status"] == "passed", result.stdout + result.stderr
    bench = json.loads((tmp_path / "bench.json").read_text(encoding="utf-8"))
    assert {"user_agent", "gpu", "canvas", "pixel_ratio", "profiles"} <= bench.keys()
    tile = json.loads((ROOT / "dist" / aoi / "tile.json").read_text(encoding="utf-8"))
    assert set(bench["profiles"]) == set(tile["profiles"]) == set(PROFILES)
    for name, profile in bench["profiles"].items():
        assert {"live_tris", "live_draws", "frame_ms_p50", "frame_ms_p95", "frac_longer_than_1p5_median"} <= profile.keys()
        assert profile["frames"] == 600 and profile["frame_ms_p95"] >= profile["frame_ms_p50"] > 0
        assert 0 <= profile["frac_longer_than_1p5_median"] <= 1
        assert profile["live_tris"] >= tile["profiles"][name]["terrain_tris"]
        assert profile["live_draws"] >= tile["profiles"][name]["terrain_draws"]


@NEEDS_DIST
def test_config_json_holds_built_aoi_and_keeps_other_keys(served):
    path = ROOT / "site" / "config.json"
    original = path.read_bytes()
    assembly_keys = ("aoi", "aois", "contexts", "reports", "room", "walkthrough_path", "asset_revisions", "asset_workflows")
    assembly = {key: json.loads(original)[key] for key in assembly_keys}
    try:
        authored = {"aoi": "stale", "video_url": "https://example.test/v", "extra": 1}
        path.write_text(json.dumps(authored), encoding="utf-8")
        site.build(ROOT, AOI)
        assert json.loads(path.read_bytes()) == {"repo_url": "", **authored, **assembly}
        path.unlink()
        site.build(ROOT, AOI)
        assert json.loads(path.read_bytes()) == {**assembly, "video_url": "", "repo_url": ""}
    finally:
        path.write_bytes(original)

@NEEDS_DIST
def test_config_json_room_key_tracks_the_room_photo(served):
    """The viewer requests assets/room.jpg only when `room` is true, so an absent photo logs no 404."""
    photo, cfg = ROOT / "assets" / "room.jpg", ROOT / "site" / "config.json"
    if not ROOM:
        photo.write_bytes(bytes([0xFF, 0xD8, 0xFF, 0xD9]))
    try:
        site.build(ROOT, AOI)
        assert json.loads(cfg.read_text(encoding="utf-8"))["room"] is True
        assert (ROOT / "site" / "assets" / "room.jpg").is_file()
    finally:
        if not ROOM:
            photo.unlink()
            site.build(ROOT, AOI)
    assert json.loads(cfg.read_text(encoding="utf-8"))["room"] is ROOM


def test_viewer_check_leaves_site_alone():
    """Regression: viewer_check.mjs rebuilt site/ with a two-key config.json, so test_site_tree_matches_13_9 failed
    after it. It now builds its own tree under build/wp09/."""
    js = (ROOT / "tests" / "viewer_check.mjs").read_text(encoding="utf-8")
    assert "const site = join(root, 'build', 'wp09', 'site');" in js and "join(root, 'site')" not in js


def test_serve_survives_a_burst_of_connections(served):
    """A page opens ~20 connections at once; the listen backlog must not reset them (found under load, WP10g)."""
    import socket
    port, bad = int(served.rsplit(":", 1)[1]), []

    def one():
        try:
            with socket.create_connection(("127.0.0.1", port), timeout=10) as s:
                s.sendall(b"GET /config.json HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n")
                if not s.recv(100):
                    bad.append(1)
        except OSError:
            bad.append(1)

    threads = [threading.Thread(target=one) for _ in range(200)]
    [t.start() for t in threads]
    [t.join() for t in threads]
    assert not bad


@NEEDS_DIST
@pytest.mark.skipif(not (ROOT / "dist" / AOI / "validation.json").exists(), reason="run `tilepipe validate` first")
def test_site_report_matches_final_validation_json(served):
    """Regression: site/report/ is shared by every AOI, so a stale report (another AOI's failing validate) survived
    `site` and showed profile FAIL while dist/<aoi>/validation.json had none. `site` re-renders it from that file."""
    import re

    from tilepipe.report.render import render
    from tilepipe.validate.runner import verdict_text
    doc = json.loads((ROOT / "dist" / AOI / "validation.json").read_text(encoding="utf-8"))
    profiles = [s.split(":", 1)[1] for s in doc["summary"] if s.startswith("profile:")]
    stale = {**doc, "summary": {s: {**c, "fail": c["fail"] + 1} for s, c in doc["summary"].items()}}
    report = ROOT / "site" / "report" / "technical.html"

    def cells():
        html = report.read_text(encoding="utf-8")
        return {p: re.search(rf'<tr><td>{p}</td><td><span class="chip \w+">([^<]*)</span>', html)[1] for p in profiles}

    try:
        # Simulate a stale artifact at the preserved static report route.
        staged = render(ROOT, AOI, stale, ROOT / "build" / "report-regression")
        report.write_bytes(staged.read_bytes())
        assert profiles and all(v.startswith("FAIL") for v in cells().values())
        site.build(ROOT, AOI)
        assert cells() == {p: verdict_text(doc["summary"][f"profile:{p}"]) for p in profiles}
    finally:
        site.build(ROOT, AOI)


@NEEDS_DIST
def test_technical_reports_label_unavailable_overdraw_on_both_routes_and_alias(served):
    reports = [f"technical-{aoi}.html" for aoi in AOIS] + ["technical.html"]
    for report in reports:
        with urllib.request.urlopen(f"{served}/report/{report}", timeout=10) as response:
            html = response.read().decode("utf-8")
        assert '<h3 id="overdraw">Mean overdraw</h3>' in html, report
        assert "No matching overdraw measurement is recorded for this report." in html, report
        assert "Mean overdraw [MEASURED]" not in html, report
