"""Checks for public inventory, measurement scope and the opaque look's ground disc."""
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
WORDS = {1: "one", 2: "two", 3: "three", 4: "four", 5: "five", 6: "six", 7: "seven", 8: "eight", 9: "nine", 10: "ten"}


def read(rel: str) -> str:
    return (ROOT / rel).read_text(encoding="utf-8")


# ---------------------------------------------------------------- counts in text

def test_readme_profile_count_matches_the_profile_files():
    n = len(list((ROOT / "profiles").glob("*.toml")))
    text = read("README.md")
    assert f"{WORDS[n]} hardware budget profiles" in text and f"{WORDS[n].capitalize()} hardware profiles." in text
    assert "profiles are design budgets derived from public guidance" in text
    assert not re.search(r"\b(?:two|four|five) hardware (?:budget )?profiles", text, re.I)


def test_entity_count_in_text_matches_the_assets():
    records = [json.loads(path.read_text(encoding="utf-8"))
               for path in (ROOT / "assets" / "entities").glob("ent_*/export/entity.json")]
    assert all(record["schema"] == 2 for record in records)
    scene = sum(record["usage_domain"] == "scene" for record in records)
    scans = sum(record["usage_domain"] == "inspection_only" and record["provenance"]["kind"] == "scan_reference"
                for record in records)
    assert scene + scans == len(records)
    assert f"{WORDS[len(records)].capitalize()} Tripo-generated PBR assets" in read("README.md")
    assert "inspection-only scan reference" in read("README.md")
    assert (f"{WORDS[scene].capitalize()} are field props and {WORDS[scans]} is an inspection-only scan reference."
            in read("README.md"))
    assert f"{WORDS[len(records)]} entities" in read("docs/VERIFICATION_GUIDE.md")


def test_readme_does_not_call_the_generated_entities_hand_modeled():
    assert "hand-modeled" not in read("README.md")


def test_readme_points_to_the_live_workbench():
    text = read("README.md")
    assert "walkthrough.mp4" not in text
    assert "https://mcbradd.github.io/terrain-tile-demo/" in text


def test_device_measurement_steps_are_written_and_claim_no_measurement():
    v = read("docs/VERIFICATION.md")
    assert "Physical phone and headset performance remain unmeasured." in v
    guide = read("docs/VERIFICATION_GUIDE.md")
    for step in ("adb reverse", "?bench=1&sustain=300", "uv run tilepipe measurements"):
        assert step in guide, step


def test_measurements_page_has_a_phone_row_marked_not_measured(tmp_path):
    from tilepipe.report import measurements
    out = measurements.render_measurements(ROOT, tmp_path)
    html = out.read_text(encoding="utf-8")
    assert "<h2>Phone</h2>" in html and "Not yet measured." in html and "No headset performance was measured." in html


# ---------------------------------------------------------------- panel profile list

def test_blender_panel_has_no_profile_name_literal():
    src = read("blender/tilepipe_tools/__init__.py")
    for name in config.load_profiles(ROOT):
        assert f'"{name}"' not in src, name
    assert "profile_names" in src


# ---------------------------------------------------------------- ground disc

@pytest.mark.skipif(not shutil.which("node"), reason="node not found")
def test_ground_disc_counts_stay_within_every_profile_limit():
    """In the opaque look the viewer draws a 96-triangle disc, one draw, that no rule counts. Live counts with the disc
    on stay within each profile's frame triangle and draw call limits, and the disc adds exactly its own counts."""
    if not (config.dist_dir(ROOT, AOI) / "tile.json").exists():
        pytest.skip("dist/ is not built")
    site.build(ROOT, AOI)
    server = site.make_server(ROOT, 0)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        r = subprocess.run(["node", str(ROOT / "tests" / "disc_check.mjs"), f"http://127.0.0.1:{server.server_address[1]}"],
                           cwd=ROOT, capture_output=True, text=True, timeout=600)
    finally:
        server.shutdown()
        server.server_close()
    if r.returncode == 77:
        pytest.skip(r.stdout.strip())
    assert r.returncode == 0 and "FAIL" not in r.stdout, r.stdout + r.stderr
    doc = json.loads(next(ln for ln in r.stdout.splitlines() if ln.startswith("DISC ")).removeprefix("DISC "))
    assert doc["disc"] == {"tris": 96, "draws": 1}
    profiles = config.load_profiles(ROOT)
    assert set(doc["profiles"]) == set(profiles)
    for name, d in doc["profiles"].items():
        budget = profiles[name]["budget"]
        assert d["on"]["triangles"] - d["off"]["triangles"] == 96, name
        assert d["on"]["calls"] - d["off"]["calls"] == 1, name
        assert d["on"]["triangles"] <= budget["frame_tris_max"], (name, d["on"])
        assert d["on"]["calls"] <= budget["draw_calls_max"], (name, d["on"])
        assert d["noteOn"]["hidden"] is False and "96 triangles, 1 draw, not in the counts above" in d["noteOn"]["text"]
        assert d["noteOffHidden"] is True
