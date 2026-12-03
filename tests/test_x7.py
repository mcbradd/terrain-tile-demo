"""X7: the bench measures the frame pacing a user's page gets.

Interleaved headed bench runs on the build machine showed two viewer costs. Without the bench's GPU timer query, which
flushes as a side effect, more frames ran long, so the bench paced better than a user's page. And a 250 ms track
readout timer ran from load although the track is off by default. These checks keep both fixes in place.
"""
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
MAIN = (ROOT / "viewer" / "src" / "main.js").read_text(encoding="utf-8")
HUD = (ROOT / "viewer" / "src" / "hud.js").read_text(encoding="utf-8")


def _body(src, head):
    start = src.index(head)
    return src[start:src.index("\n}\n", start)]


def test_every_frame_flushes_whether_or_not_the_bench_timer_runs():
    signature = re.search(r"function frame\([^)]*\)\s*\{", MAIN)
    assert signature is not None
    frame = _body(MAIN, signature.group())
    flush = frame.find("r.getContext().flush();")
    composite = re.search(r"r\.render\(compositeScene,\s*compositeCam\);", frame)
    assert composite is not None and flush > composite.start() > 0
    assert "if (viewer.gpuTimer)" not in frame[flush - 40:flush], "the flush must not depend on the bench timer"


def test_track_readout_timer_starts_only_with_the_layers():
    calls = re.findall(r"setInterval\(showTrack", HUD)
    assert len(calls) == 1, calls
    sync = _body(HUD, "function syncTrackTimer() {")
    assert "viewer.toggles.layers && !trackTimer" in sync and "clearInterval(trackTimer)" in sync
    assert "syncTrackTimer();" in _body(HUD, "export function refresh() {")
    assert "setInterval(showTrack" not in _body(HUD, "function cursorPanel() {")
