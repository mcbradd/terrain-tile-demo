"""X5 (D-27): the third profile and the claim that a profile file is all a new profile needs, the device measurements
page, and the browser check of the bench additions and presenter mode (tests/device_check.mjs)."""
import json
import re
import shutil
import subprocess
import threading
from pathlib import Path

import pytest

from tilepipe import batch, config, site
from tilepipe.config import UsageError
from tilepipe.report import measurements
from tilepipe.validate import rules_meta  # noqa: F401  (registers META-01)
from tilepipe.validate.registry import RULES, Context

ROOT = Path(__file__).resolve().parents[1]
AOI = config.default_aoi(ROOT)
NEEDS_DIST = pytest.mark.skipif(not (config.dist_dir(ROOT, AOI) / "tile.json").exists(), reason="dist/ is not built")


def _ctx(root):
    return Context(root=root, aoi="x", profiles=config.load_profiles(root), looks={}, entity_lods={}, options={}, cache={})


# ---------------------------------------------------------------- third profile

def test_third_profile_is_a_file_with_assumed_labels_and_meta01():
    text = (ROOT / "profiles" / "integrated_laptop.toml").read_text(encoding="utf-8")
    assert text.count("ASSUMED") >= 4 and "Quest Pro" in text
    assert RULES["META-01"].check(_ctx(ROOT), "profile:integrated_laptop").status == "PASS"
    p = config.load_profiles(ROOT)["integrated_laptop"]
    assert p["budget"]["frame_tris_max"] == int(p["anchor"]["frame_tris"] * p["share"]["content"])
    assert p["budget"]["draw_calls_max"] == int(p["anchor"]["draw_calls"] * p["share"]["content"])
    assert config.schema_errors(p, "profile") == []


@NEEDS_DIST
def test_third_profile_flows_through_the_build_outputs():
    tile = json.loads((config.dist_dir(ROOT, AOI) / "tile.json").read_text(encoding="utf-8"))
    entry = tile["profiles"]["integrated_laptop"]
    prof = config.load_profiles(ROOT)["integrated_laptop"]
    assert entry["terrain_tris"] <= prof["budget"]["terrain_tris_max"] and entry["batches"]
    assert entry["terrain_draws"] == 16  # batch = "chunk"
    assert all((config.dist_dir(ROOT, AOI) / b["file"]).exists() for b in entry["batches"])
    val = json.loads((config.dist_dir(ROOT, AOI) / "validation.json").read_text(encoding="utf-8"))
    assert "profile:integrated_laptop" in val["summary"] and val["summary"]["profile:integrated_laptop"]["fail"] == 0


@NEEDS_DIST
def test_report_lists_the_third_profile_and_keeps_twelve_sections():
    from tilepipe.report import render
    val = json.loads((config.dist_dir(ROOT, AOI) / "validation.json").read_text(encoding="utf-8"))
    out = render.render(ROOT, AOI, val, ROOT / "build" / "x5_report")
    html = out.read_text(encoding="utf-8")
    assert "integrated_laptop" in html and "<script" not in html.lower()
    assert len(re.findall(r"<h2", html)) == 12


def test_hud_key_order_keeps_the_two_original_keys():
    # Keys 1 and 2 stay workstation and mobile_ar as before X5; the third profile sets `[hud] order` (D-27).
    info = site._profile_info(ROOT)
    assert {n: i["order"] for n, i in info.items()} == {"workstation": 0, "mobile_ar": 0, "integrated_laptop": 1}
    assert config.schema_errors(config.load_profiles(ROOT)["integrated_laptop"], "profile") == []


# ---------------------------------------------------------------- a fourth profile needs no code change

@pytest.fixture()
def four(tmp_path):
    shutil.copytree(ROOT / "profiles", tmp_path / "profiles")
    src = (tmp_path / "profiles" / "integrated_laptop.toml").read_text(encoding="utf-8")
    (tmp_path / "profiles" / "throwaway_gpu.toml").write_text(src.replace("integrated_laptop", "throwaway_gpu"),
                                                              encoding="utf-8")
    return tmp_path


def test_fourth_profile_file_is_picked_up_by_config_meta_batch_and_site(four):
    profs = config.load_profiles(four)
    assert list(profs) == ["integrated_laptop", "mobile_ar", "throwaway_gpu", "workstation"]
    assert RULES["META-01"].check(_ctx(four), "profile:throwaway_gpu").status == "PASS"
    info = site._profile_info(four)
    assert info["throwaway_gpu"]["label"] == "Throwaway Gpu" and info["throwaway_gpu"]["look"] == "opaque"
    assert info["throwaway_gpu"]["budget"]["draw_calls_max"] == 80
    assert batch.tau(profs["throwaway_gpu"]) == batch.tau(profs["integrated_laptop"])


@NEEDS_DIST
def test_fourth_profile_changes_the_lod_selection_it_is_given(four):
    stats = json.loads((config.build_dir(ROOT, AOI) / "lod_stats.json").read_text(encoding="utf-8"))
    from tilepipe import presubmit
    presubmit.set_share(four, "throwaway_gpu", 0.08)
    p = config.load_profiles(four)["throwaway_gpu"]
    base = config.load_profiles(four)["integrated_laptop"]
    tight = batch.select(stats, batch.tau(p), p["budget"]["terrain_tris_max"])
    loose = batch.select(stats, batch.tau(base), base["budget"]["terrain_tris_max"])
    assert tight["budget_forced"] and tight["terrain_tris"] <= p["budget"]["terrain_tris_max"]
    assert tight["e_star_m"] > loose["e_star_m"]


def test_no_profile_name_is_hard_coded_in_code():
    names = sorted(config.load_profiles(ROOT))
    code = [*sorted((ROOT / "viewer" / "src").glob("*.js")), *sorted((ROOT / "src" / "tilepipe").rglob("*.py"))]
    for f in code:
        # The independent release matrix explicitly names the approved six
        # AOI/profile cells; runtime selection and budget logic remain generic.
        if f.parent == ROOT / "src/tilepipe" and f.name in {
            "evidence_index.py", "release_policy.py", "release_build.py", "release_unity.py",
        }:
            continue
        text = f.read_text(encoding="utf-8")
        for n in names:
            assert not re.search(rf"""["']{n}["']""", text), f"{f.name} names profile {n}"


def test_release_matrix_covers_every_configured_profile():
    from tilepipe.release_policy import PROFILES
    assert set(PROFILES) == set(config.load_profiles(ROOT))


# ---------------------------------------------------------------- device measurements page

def _profile(**extra):
    return {"live_tris": 150000, "live_draws": 12, "frame_ms_p50": 16.7, "frame_ms_p95": 18.2,
            "frac_longer_than_1p5_median": 0.004, "frames": 600, **extra}


def _bench(label="ANGLE (Example GPU) | Chrome 150 on Android", **extra):
    return {"user_agent": "Mozilla/5.0 (Linux; Android 15) Chrome/150", "gpu": "Example GPU", "device_label": label,
            "canvas": {"width": 1080, "height": 2200}, "pixel_ratio": 2.625, "gpu_timer": "unavailable",
            "profiles": {"mobile_ar": _profile(), "workstation": _profile(live_tris=500000, live_draws=30)}, **extra}


def _sustained():
    w = [{"t_start_s": 30 * i, "frames": 1800, "frame_ms_p50": 16.7, "frame_ms_p95": 18.0 + 2 * i,
          "frame_ms_p99": 25.0, "frame_ms_max": 40.0} for i in range(4)]
    return {"profile": "mobile_ar", "seconds": 120, "window_s": 30, "windows": w}


def _root(tmp_path):
    shutil.copytree(ROOT / "profiles", tmp_path / "profiles")
    return tmp_path


def test_measurements_page_empty(tmp_path):
    html = measurements.render_measurements(_root(tmp_path), tmp_path / "out").read_text(encoding="utf-8")
    assert "No device measurements recorded" in html and "<rect" not in html
    assert "No headset performance was measured." in html and "<script" not in html.lower()


def test_measurements_page_table_and_sustained_svg(tmp_path):
    root = _root(tmp_path)
    src = tmp_path / "bench.json"
    src.write_text(json.dumps(_bench(sustained=_sustained())), encoding="utf-8")
    stored = measurements.add(root, src)
    assert stored.name == "angle_example_gpu_chrome_150_on_android.json"
    html = measurements.render_measurements(root, tmp_path / "out").read_text(encoding="utf-8")
    assert "ANGLE (Example GPU) | Chrome 150 on Android" in html
    assert html.count("<rect") == 4 and html.count("<svg") == 1
    assert "150,000 / 187,500" in html and "12 / 20" in html           # mobile_ar: live counts against its budget
    assert "500,000 / 600,000" in html                                  # workstation
    assert "unavailable" in html                                        # GPU time is not claimed without the extension
    assert "<script" not in html.lower() and chr(0x2014) not in html and "url(" not in html
    assert not re.search(r"""(?:src|href)\s*=\s*["'](?:[a-z]+:)?//|http""", html, re.I)


def test_measurements_page_shows_gpu_time_when_recorded(tmp_path):
    root = _root(tmp_path)
    doc = _bench(gpu_timer="EXT_disjoint_timer_query_webgl2")
    doc["profiles"]["mobile_ar"].update(gpu_ms_p50=4.2, gpu_ms_p95=5.1, gpu_samples=500)
    (tmp_path / "b.json").write_text(json.dumps(doc), encoding="utf-8")
    measurements.add(root, tmp_path / "b.json")
    html = measurements.render_measurements(root, tmp_path / "out").read_text(encoding="utf-8")
    assert "4.2 / 5.1" in html


@pytest.mark.parametrize("mutate", [
    lambda d: d.pop("device_label"),
    lambda d: d["profiles"]["mobile_ar"].pop("frame_ms_p95"),
    lambda d: d.update(profiles={}),
    lambda d: d.update(user_agent="Mozilla/5.0 (X11; Linux) at C:" + chr(92) + "Users" + chr(92) + "someone"),
    lambda d: d.update(device_label="GPU | Chrome 1 on /" + "home/someone"),
    lambda d: d.update(gpu="someone@example.org"),
])
def test_measurements_add_rejects_incomplete_or_personal_files(tmp_path, mutate):
    doc = _bench()
    mutate(doc)
    (tmp_path / "bad.json").write_text(json.dumps(doc), encoding="utf-8")
    with pytest.raises(UsageError):
        measurements.add(_root(tmp_path), tmp_path / "bad.json")
    assert not (tmp_path / measurements.DIR).exists()


def test_measurements_cli_stores_and_renders(tmp_path, capsys):
    from tilepipe import cli
    (tmp_path / "b.json").write_text(json.dumps(_bench()), encoding="utf-8")
    shutil.copytree(ROOT / "profiles", tmp_path / "profiles")
    shutil.copy(ROOT / "aois.toml", tmp_path / "aois.toml")
    assert cli._dispatch(cli._parser(()).parse_args(["measurements", str(tmp_path / "b.json")]), tmp_path) == 0
    assert (tmp_path / "site" / "report" / "measurements.html").exists()
    assert "stored" in capsys.readouterr().out


# ---------------------------------------------------------------- required presenter behavior

def assert_presenter_result(result):
    details = result.stdout + result.stderr
    if result.returncode == 77:
        pytest.fail("Required presenter browser could not launch:\n" + details)
    assert result.returncode == 0 and "FAIL" not in result.stdout, details
    for outcome in ("standard workbench opens without the legacy timed presenter", "HUD offers every profile of tile.json",
                    "a right arrow past the last step ends the tour and restores profile and look"):
        assert f"PASS {outcome}" in result.stdout, details


def test_presenter_requires_a_working_browser():
    missing = subprocess.CompletedProcess(["device_check.mjs"], 77, "", "Browser setup failed")
    with pytest.raises(pytest.fail.Exception, match="Required presenter browser could not launch"):
        assert_presenter_result(missing)


@pytest.mark.functional
@NEEDS_DIST
def test_device_check_presenter_mode():
    site.build(ROOT, AOI)
    server = site.make_server(ROOT, 0)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        r = subprocess.run(["node", str(ROOT / "tests" / "device_check.mjs"), f"http://127.0.0.1:{server.server_address[1]}", "--skip-bench"],
                           cwd=ROOT, capture_output=True, text=True, timeout=120)
    finally:
        server.shutdown()
        server.server_close()
    assert_presenter_result(r)
