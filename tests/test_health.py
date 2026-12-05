"""X2: pipeline health page (inline SVG, no script) and the team practice page."""
import json
import re
from pathlib import Path

from tilepipe.report import health

ROOT = Path(__file__).resolve().parents[1]
RUN = {"aoi": "a_01", "commit": "abc1234", "date": "2026-11-20", "pass": 60, "warn": 2, "fail": 0, "skip": 5,
       "fail_expected_by_fixtures": 0, "build_seconds": 3.1}


def _page(tmp_path, runs):
    (tmp_path / "docs").mkdir()
    (tmp_path / health.HISTORY).write_text(json.dumps({"schema": 1, "runs": runs}), encoding="utf-8")
    return health.render_health(tmp_path, tmp_path / "out").read_text(encoding="utf-8")


def test_health_page_svg_no_script_no_external_url(tmp_path):
    html = _page(tmp_path, [RUN, {**RUN, "commit": "def5678", "fail": 3}])
    assert "<svg" in html and html.count("<rect") == 8
    assert "<script" not in html.lower() and chr(0x2014) not in html and "url(" not in html
    assert not re.search(r"""(?:src|href)\s*=\s*["'](?:[a-z]+:)?//|http""", html, re.I)
    assert "def5678" in html and "No headset performance was measured." in html


def test_health_page_empty_history(tmp_path):
    html = _page(tmp_path, [])
    assert "No runs recorded" in html and "<rect" not in html


def test_committed_history_is_real_records():
    runs = json.loads((ROOT / health.HISTORY).read_text(encoding="utf-8"))["runs"]
    assert runs and all(set(RUN) <= set(r) for r in runs)
    assert all(r["pass"] + r["warn"] + r["fail"] + r["skip"] > 0 for r in runs)


def test_report_links_health_page_without_new_heading():
    t = (ROOT / "src/tilepipe/report/report.html.j2").read_text(encoding="utf-8")
    assert 'href="health.html"' in t and len(re.findall(r"<h2>", t)) == 12


def test_team_practice_page():
    s = (ROOT / "docs/TEAM_PRACTICE.md").read_text(encoding="utf-8")
    assert len(s.split()) <= 600 and chr(0x2014) not in s
    assert "## Gate owners" in s and "## Definition of done" in s
    assert not re.search("and" + "uril|lat" + "tice|eagle" + "eye|sand" + " table", s, re.I)
    assert "D-24" in (ROOT / "docs/DECISIONS.md").read_text(encoding="utf-8")
