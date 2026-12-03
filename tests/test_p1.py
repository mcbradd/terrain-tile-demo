"""P1.3 overdraw view and report row, P1.5 slope-class overlay, P1.6 rise-in (SPEC 2.2). Browser part: tests/p1_check.mjs."""
import json
import re
import shutil
import subprocess
import threading
from pathlib import Path

import pytest

from tilepipe import config, site

ROOT = Path(__file__).resolve().parents[1]
AOI = config.default_aoi(ROOT)
NEEDS_DIST = pytest.mark.skipif(not (ROOT / "dist" / AOI / "tile.json").exists(), reason="run `tilepipe build` first")
NEEDS_NODE = pytest.mark.skipif(not shutil.which("node"), reason="node not found")
DOC = {"canvas": {"width": 1920, "height": 1080}, "pixel_ratio": 1,
       "camera": {"view": "default", "target_m": [0, 0.05, 0], "distance_m": 1.9, "elevation_deg": 32,
                  "azimuth_deg": 150, "fov_deg": 40},
       "method": "Fragments per covered pixel.",
       "profiles": {"workstation": {"mean_overdraw": 1.25, "fragments": 125, "covered_px": 100},
                    "mobile_ar": {"mean_overdraw": 1.5, "fragments": 150, "covered_px": 100}}}


@NEEDS_DIST
@pytest.mark.parametrize("legacy_capture", [None, DOC, {"profiles": "malformed"}])
def test_report_does_not_promote_unbound_overdraw(tmp_path, monkeypatch, legacy_capture):
    from tilepipe.report.render import render
    # An old machine-local diagnostic has no source/content binding. Neither its
    # presence nor its shape may turn the current report into measured evidence.
    actual_build_dir = config.build_dir
    isolated_build = tmp_path / "build"
    isolated_build.mkdir()
    for name in ("lod_stats.json", "build_info.json"):
        original = actual_build_dir(ROOT, AOI) / name
        if original.exists():
            shutil.copy2(original, isolated_build / name)
    if legacy_capture is not None:
        (isolated_build / "overdraw.json").write_text(json.dumps(legacy_capture), encoding="utf-8")
    monkeypatch.setattr(config, "build_dir", lambda root, aoi: isolated_build)
    doc = {"schema": 1, "aoi": AOI, "summary": {}, "results": []}
    html = render(ROOT, AOI, doc, out_dir=tmp_path / "report").read_text(encoding="utf-8")
    assert 'id="overdraw">Mean overdraw</h3>' in html
    assert "Unavailable. No matching overdraw measurement is recorded for this report." in html
    assert "Mean overdraw [MEASURED]" not in html
    assert "Measured in the viewer on the build machine at" not in html


def test_slope_overlay_is_off_by_default_and_split_at_15_and_30():
    src = (ROOT / "viewer" / "src" / "shaders" / "terrain.frag.glsl").read_text(encoding="utf-8")
    assert re.search(r"deg < 15\.0\).*\n.*deg < 30\.0\)", src)
    assert "mix(lit, tintLit, 0.6 * u_slopeClasses)" in src   # 0 leaves the 10.3 color unchanged
    assert re.search(r"slope: false", (ROOT / "viewer" / "src" / "main.js").read_text(encoding="utf-8"))


@pytest.fixture(scope="module")
def p1_run(tmp_path_factory):
    site.build(ROOT, AOI)
    server = site.make_server(ROOT, 0)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    out = tmp_path_factory.mktemp("p1") / "overdraw.json"
    try:
        r = subprocess.run(["node", str(ROOT / "tests" / "p1_check.mjs"), f"http://127.0.0.1:{server.server_address[1]}",
                            "--overdraw-out", str(out)], cwd=ROOT, capture_output=True, text=True, timeout=600)
    finally:
        server.shutdown()
        server.server_close()
    if r.returncode == 77:
        pytest.skip(r.stdout.strip())
    return r, out


@NEEDS_DIST
@NEEDS_NODE
def test_p1_browser_check(p1_run):
    r, _ = p1_run
    assert r.returncode == 0, r.stdout + r.stderr
    for line in ("interactive first frame under 10 s", "rise-in lasts 1.2 s", "rise-in ends on the exact table transform",
                 "rise-in is skipped with ?probe=1", "key O selects the overdraw view", "Debug Overdraw radio",
                 "key S turns on slope classes", "slope legend is on screen and says illustrative",
                 "Slope classes checkbox turns it off", "overdraw.json per profile at the default view"):
        assert f"PASS {line}" in r.stdout, r.stdout


@NEEDS_DIST
@NEEDS_NODE
def test_p1_overdraw_raw_diagnostic_is_complete(p1_run):
    result, out = p1_run
    assert result.returncode == 0, result.stdout + result.stderr
    doc = json.loads(out.read_text(encoding="utf-8"))
    assert set(doc["profiles"]) == set(config.load_profiles(ROOT)) >= {"workstation", "mobile_ar"}
    assert doc["camera"]["view"] == "default"
    assert doc["canvas"]["width"] == 1920
    assert all(row["mean_overdraw"] >= 1 and row["covered_px"] > 0
               for row in doc["profiles"].values())
