"""Real renderer integration of raw frame capture; no device-performance claim."""
import subprocess

from test_site import ROOT, served  # Reuse the real assembled-site server fixture.


def test_actual_renderer_frame_capture(served):
    result = subprocess.run(["node", "tests/bench_capture_check.mjs", served + "/"],
                            cwd=ROOT, capture_output=True, text=True, timeout=120)
    assert result.returncode == 0, result.stdout + result.stderr
