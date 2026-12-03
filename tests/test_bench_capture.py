"""Real renderer integration of raw frame capture; no device-performance claim."""
from test_site import browser_check, served  # Reuse the real assembled-site server fixture.


def test_actual_renderer_frame_capture(served):
    result = browser_check("tests/bench_capture_check.mjs", served + "/")
    assert result.returncode == 0, result.stdout + result.stderr
